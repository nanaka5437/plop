let canvas = document.getElementById('canvas');

let wasm;
let __memoryLen = 0;
let imageData;
let renderBaseData;
let renderTemperatureData;
let fluidDensity;
let fluidVelocityX;
let fluidVelocityY;
let renderer;
let pendingCanvasSize = null;
let simulationBusy = false;
const pendingSimulationActions = [];

function mutateSimulation(action) {
    if(simulationBusy) pendingSimulationActions.push(action);
    else action();
}

function callSimulationExport(name, ...args) {
    mutateSimulation(() => wasm.exports[name](...args));
}

function applyPendingSimulationActions() {
    const actions = pendingSimulationActions.splice(0);
    for(const action of actions) action();
}

function refreshMemoryViews() {
    if(wasm.exports.memory.buffer.byteLength !== __memoryLen) refreshImageData();
}

// Enable with ?profile=1. The rolling snapshot can then be read from
// window.plopPerformance without adding work to normal gameplay.
const profilingEnabled = new URLSearchParams(location.search).get('profile') === '1';
const diagnosticsEnabled = new URLSearchParams(location.search).get('debug') === '1';
const requestedFluidSize = Number(new URLSearchParams(location.search).get('fluid'));
const profilingWindow = 120;
let profilingSamples = 0;
let profilingFrameIntervals = 0;
let profilingPreviousFrameStart = 0;
let profilingTotals = {frame: 0, work: 0, draw: 0, tick: 0, blit: 0};

let areaOfEffect = 3;
let elementInBrush;
let paused = false;
let categorySelected = 'brittle';
let lastSelected = 'SAND';

let isUploading = false;
let state = null;
const isGitHubPages = location.hostname.endsWith('.github.io');

let diagnosticsPanel;
function recordDebug(stage, detail = '') {
    if(!diagnosticsEnabled) return;
    const entry = {
        stage,
        detail: String(detail),
        renderer: window.plopRenderer || 'initializing',
        canvas: `${canvas.width}x${canvas.height}`,
        memoryMiB: wasm ? Math.round(wasm.exports.memory.buffer.byteLength / 1024 / 1024) : 0,
        time: Math.round(performance.now())
    };
    window.plopDebug = entry;
    console.info('[PLOP debug]', entry);
    if(!diagnosticsPanel) {
        diagnosticsPanel = document.createElement('pre');
        Object.assign(diagnosticsPanel.style, {
            position: 'fixed', top: '8px', left: '8px', margin: '0', padding: '8px',
            color: '#00ff88', background: '#000c', zIndex: '10', font: '12px monospace'
        });
        document.body.append(diagnosticsPanel);
    }
    diagnosticsPanel.textContent = JSON.stringify(entry, null, 2);
}

window.addEventListener('error', event => recordDebug('uncaught-error', event.message));
window.addEventListener('unhandledrejection', event => recordDebug('unhandled-rejection', event.reason));

function setSize(n) {
    recordDebug('resize-start', n);
    canvas.width = 75 * n;
    canvas.height = 75 * n;
    const automaticFluidSize = canvas.width >= 1200 ? 300 : canvas.width >= 600 ? 150 : 75;
    const fluidSize = [75, 150, 300].includes(requestedFluidSize) && requestedFluidSize <= canvas.width
        ? requestedFluidSize : automaticFluidSize;
    recordDebug('resize-before-wasm', `${canvas.width}x${canvas.height}, fluid ${fluidSize}`);
    wasm.exports.setSizeWithFluid(canvas.width, canvas.height, 0, fluidSize);
    recordDebug('resize-after-wasm');
    renderer.resize(wasm.exports.getFluidSize());
    recordDebug('resize-after-renderer');
    refreshImageData();
    updateRendererTooltip();
    recordDebug('resize-complete');
}

// A resize replaces resources used by the preceding present() submission.
// The renderer retires those resources asynchronously so the frame loop does
// not block while the GPU is presenting.
function requestCanvasResize(n) {
    recordDebug('resize-requested', n);
    pendingCanvasSize = n;
}

function applyPendingCanvasResize() {
    if(pendingCanvasSize == null) return;
    const size = pendingCanvasSize;
    pendingCanvasSize = null;
    recordDebug('resize-applying', size);
    setSize(size);
}

function refreshImageData() {
    __memoryLen = wasm.exports.memory.buffer.byteLength;
    const view = createView('Uint8Clamped', 'imageData', canvas.width * canvas.height * 4, true);
    imageData = renderer.isWebGPU ? view : new ImageData(view, canvas.width, canvas.height);
    if(renderer.isWebGPU) {
        renderBaseData = createView('Uint32', 'renderBaseData', canvas.width * canvas.height, true);
        renderTemperatureData = createView('Float32', 'renderTemperatureData', canvas.width * canvas.height, true);
        const fluidCount = wasm.exports.getFluidSize() ** 2;
        fluidDensity = new Float32Array(wasm.exports.memory.buffer, wasm.exports.getFluidDensityBuffer(), fluidCount);
        fluidVelocityX = new Float32Array(wasm.exports.memory.buffer, wasm.exports.getFluidVelocityXBuffer(), fluidCount);
        fluidVelocityY = new Float32Array(wasm.exports.memory.buffer, wasm.exports.getFluidVelocityYBuffer(), fluidCount);
    }
}

const toolList = [
    {
        name: 'draw',
        symbol: '\u0008',
        constructor: PaintTool
    }, {
        name: 'erase',
        symbol: '\u0000',
        constructor: EraseTool
    }, {
        name: 'line',
        symbol: '\u0009',
        constructor: LineTool
    }, {
        name: 'wind',
        symbol: '\u0010',
        constructor: WindTool
    }
];
const tools = [new PaintTool, new EraseTool];
const toolColors = ['#ffd9b5', '#b5f1ff'];

let resizeMenuOpen = false;
const controls = [
    {
        name: 'pause',
        symbol: '\u0011',
        callback(node, text){
            paused = !paused;
            node.changeText(paused ? '\u0012' : '\u0011');
            text.changeText(!paused ? 'PAUSE' : 'RESUME');
        }
    }, {
        name: 'step',
        mutates: true,
        symbol: '\u0015',
        callback() {
            wasm.exports.tick();
        }
    }, {
        name: 'reset',
        mutates: true,
        symbol: '\u0013',
        callback() {
            wasm.exports.changeScene();
        }
    }, {
        name: 'resize',
        symbol: '\u0014',
        callback() {
            if(resizeMenuOpen) {
                renderList[Element.getElementIndexById('resizeMenuCancel')].onmousedown();
            } else {
                resizeMenuOpen = true;
                const {top,left,right,bottom} = canvas.getBoundingClientRect();
                const minDim = Math.min(window.innerWidth, window.innerHeight);
                const scaleF = minDim < 741 ? range(minDim / 741, 0.1, 1.5) : 2;
                const description = new TextNode('Resize canvas', 1.8 * scaleF, new Vec2(left + (right - left) / 2, top + (bottom - top) / 2 - 60 * scaleF), 'center');
                renderList.push(description);

                let buttonRowWidth = 0;
                const sizes = [1, 2, 4, 6, 8, 10, 15, 20];
                for(let i = 0; i < sizes.length; ++i) {
                    buttonRowWidth += new Button(sizes[i] * 75 + '²', 1 * scaleF, new Vec2()).width + 4 * scaleF;
                }
                let resButtonX = 0;
                const buttons = [];
                for(let i = 0; i < sizes.length; ++i) {
                    const val = sizes[i];
                    const resButton = new Button(sizes[i] * 75 + '²', 1 * scaleF, new Vec2(left + (right - left) / 2 + resButtonX - buttonRowWidth / 2, top + (bottom - top) / 2 - 20 * scaleF));
                    resButton.on('mouseenter', () => {
                        document.body.style.cursor = 'pointer';
                    });
                    resButton.on('mouseexit', () => {
                        document.body.style.cursor = 'default'
                    });
                    resButton.on('mousedown', () => {
                        requestCanvasResize(val);
                        renderList[Element.getElementIndexById('resizeMenuCancel')].onmousedown();
                    });
                    resButtonX += resButton.width + 4 * scaleF;
                    renderList.push(resButton);
                    buttons.push(resButton);
                }
                const cancelWidth = new Button('cancel', 1 * scaleF, new Vec2()).width;
                const cancel = new Button('cancel', 1 * scaleF, new Vec2(left + (right - left) / 2 - cancelWidth / 2, top + (bottom - top) / 2 + 5 * scaleF));
                cancel.id = 'resizeMenuCancel';
                cancel.on('mouseenter', () => {
                    document.body.style.cursor = 'pointer';
                });
                cancel.on('mouseexit', () => {
                    document.body.style.cursor = 'default'
                });
                cancel.on('mousedown', () => {
                    resizeMenuOpen = false;
                    removeFromRenderList(cancel);
                    removeFromRenderList(description);
                    for(const button of buttons) {
                        removeFromRenderList(button);
                    }
                })
                renderList.push(cancel);
            }
        }
    }, {
        name: 'save state',
        mutates: true,
        symbol: '\u0016',
        callback() {
            state = exportData();
        }
    }, {
        name: 'load state',
        mutates: true,
        symbol: '\u0017',
        callback() {
            if(state) importData(state);
            else wasm.exports.changeScene(0);
        }
    }, {
        name: 'export state',
        symbol: '\u0018',
        callback() {
            state = exportData();
            const blob = new Blob([state]);
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.style.display = 'none';
            a.href = url;
            a.download = 'state.plop';
            document.body.appendChild(a);
            a.click();
            setTimeout(() => window.URL.revokeObjectURL(url), 1000);
            a.remove();
        }
    }, {
        name: 'import state',
        symbol: '\u0019',
        callback() {
            const inp = document.createElement('input');
            inp.type = 'file';
            inp.style.display = 'none';
            document.body.appendChild(inp);
            inp.oninput = () => {
                if(!inp.files || !inp.files.length) return;
                const reader = new FileReader();
                reader.onload = () => {
                    if(!reader.result) return;
                    const res = new Uint8Array(reader.result);
                    mutateSimulation(() => {
                        if(importData(res)) state = res;
                    });
                };
                reader.readAsArrayBuffer(inp.files[0]);
            }
            inp.click();
            inp.remove();
        }
    }, {
        name: 'share state',
        symbol: '\u000b',
        callback() {
            if(isUploading) return;
            isUploading = true;
            state = exportData();
            fetch('./plopstate.emb', {
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'Content-Size': state.byteLength
                },
                method: 'POST',
                body: state
            }).then(res => {
                if(res.ok) {
                    res.text().then(id => {
                        history.pushState({}, '', '/plop/' + id + '/');

                        const {top,left,right,bottom} = canvas.getBoundingClientRect();
                        const minDim = Math.min(window.innerWidth, window.innerHeight);
                const scaleF = minDim < 741 ? range(minDim / 741, 0.1, 1.5) : 2;
                        const description = new TextNode('Upload Successful', 1.8 * scaleF, new Vec2(left + (right - left) / 2, top + (bottom - top) / 2 - 60 * scaleF), 'center');
                        renderList.push(description);
                        const buttonWidths = 4 * scaleF + new Button('Copy Link', scaleF * 1.2, new Vec2()).width + new Button('Close', scaleF * 1.2, new Vec2()).width;
                        const copyURLButton = new Button('Copy Link', scaleF * 1.2, new Vec2(left + (right - left) / 2 - buttonWidths / 2, top + (bottom - top) / 2 - 40 * scaleF));
                        copyURLButton.on('mouseenter', () => {
                            document.body.style.cursor = 'pointer';
                        });
                        copyURLButton.on('mouseexit', () => {
                            document.body.style.cursor = 'default'
                        });
                        copyURLButton.on('mousedown', () => {
                            const text = window.location.href;
                            if(window.clipboardData && window.clipboardData.setData) {
                                return window.clipboardData.setData("Text", text);
                            } else if (document.queryCommandSupported && document.queryCommandSupported("copy")) {
                                const textarea = document.createElement("textarea");
                                textarea.textContent = text;
                                textarea.style.position = "fixed";
                                document.body.appendChild(textarea);
                                textarea.select();
                                try {
                                    return document.execCommand("copy");
                                } catch (ex) {
                                    console.warn("Copy to clipboard failed.", ex);
                                    return false;
                                } finally {
                                    document.body.removeChild(textarea);
                                }
                            }
                        });
                        renderList.push(copyURLButton);
                        const closeButton = new Button('Close', scaleF * 1.2, new Vec2(left + (right - left) / 2 - buttonWidths / 2 + copyURLButton.width + 2 * scaleF, top + (bottom - top) / 2 - 40 * scaleF));
                        closeButton.on('mouseenter', () => {
                            document.body.style.cursor = 'pointer';
                        });
                        closeButton.on('mouseexit', () => {
                            document.body.style.cursor = 'default'
                        });
                        closeButton.on('mousedown', () => {
                            isUploading = false;
                            removeFromRenderList(description);
                            removeFromRenderList(copyURLButton);
                            removeFromRenderList(closeButton);
                        });
                        renderList.push(closeButton);
                    })
                } else {
                    switch(res.status) {
                        case 400 : alert('You tried to upload an invalid File!'); break;
                        case 429 : alert('You have hit the rate limit, please wait at least 3 minutes and try again!'); break;
                        case 413 : alert('The file you tried to upload exceeds the file-size limit!'); break;
                        default : alert('An Unknown Error has occured, please try again later!'); break;
                    }
                    isUploading = false;
                }
            }).catch(err => {
                console.error('Failed to upload shared state:', err);
                alert('Failed to upload state, please try again later!');
                isUploading = false;
            });
        }
    }
]

const eventhandler = new EventHandler();

let infoNode;
let rendererTooltipNode;

function removeFromRenderList(el) {
    const idx = renderList.indexOf(el);
    if(idx !== -1) renderList.splice(idx, 1);
}

function updateRendererTooltip() {
    if(!rendererTooltipNode || !wasm || !renderer) return;
    rendererTooltipNode.changeText(`${renderer.isWebGPU ? 'WEBGPU' : 'CANVAS2D'} RENDERING - FLUID ${wasm.exports.getFluidSize()}²`);
}

window.constructUI = (renderList) => {
    resizeMenuOpen = false;
    isUploading = false;
    lastSelected = lookup[enumToString[elementInBrush]].name || enumToString[elementInBrush];
    const {top,left,right,bottom} = canvas.getBoundingClientRect();

    const minDim = Math.min(window.innerWidth, window.innerHeight);
                const scaleF = minDim < 741 ? range(minDim / 741, 0.1, 1.5) : 2;
    let catX = 8;
    for(const category in categories) {
        if(category == 'pseudo' || category == 'hidden') continue;
        const node = new TextNode(catSymbols[categories[category]], scaleF, new Vec2(left + catX, top - 13 * scaleF));
        node.id = 'cat_' + category;

        const buttons = [];

        let by = 0;
        let furthestRight = 0;
        let furthestBottom = 0;
        for(const element in lookup) {
            const el = lookup[element];
            if(el.category == categories[category]) {
                let _x = catX;
                const button = new Button(el.name || element, scaleF, new Vec2(left + catX - 2 * scaleF, top + by));
                if((el.name || element) == lastSelected) button.clr = toolColors[0];
                button.id = 'elementselect_' + (el.name || element);
                button.visible = false;
                let cby = by;
                button.on('mousedown', () => {
                    const ind = Element.getElementIndexById('elementselect_' + lastSelected);
                    if(ind != null) delete renderList[ind].clr;
                    const catInd = Element.getElementIndexById('cat_' + categorySelected);
                    if(catInd != null) delete renderList[catInd].clr;
                    elementInBrush = el.id;
                    button.clr = toolColors[0];
                    lastSelected = el.name || element;
                    categorySelected = category;
                    node.clr = toolColors[0];
                    renderList[Element.getElementIndexById('bounding_' + category)].onmouseexit();
                    generateFavicon(catSymbols[categories[category]]);
                    button.onmouseexit();
                });
                button.on('mouseenter', () => {
                    document.body.style.cursor = 'pointer';
                    if(eventhandler.isPhone) return;
                    const desc = new TextNode(lookup[element].description, scaleF * 0.8, new Vec2(button.width + left + _x + 8 * scaleF, top + cby + 5 * scaleF));
                    desc.id = 'description_' + element;
                    renderList.push(desc);
                });
                button.on('mouseexit', () => {
                    document.body.style.cursor = 'default';
                    if(!eventhandler.isPhone) {
                        const descIdx = Element.getElementIndexById('description_' + element);
                        if(descIdx != null) renderList.splice(descIdx, 1);
                    }
                });

                if(button.bottom > furthestBottom) furthestBottom = button.bottom;
                if(button.right > furthestRight) furthestRight = button.right;

                by += button.height + 4 * scaleF;
                renderList.push(button);
                buttons.push(button);
            }
        }

        node.on('mouseenter', () => {
            if(Element.getElementIndexById('bounding_' + category)) return;
            for(const _cat in categories) {
                const bId = Element.getElementIndexById('bounding_' + _cat);
                if(bId != null) {
                    renderList[bId].onmouseexit();
                }
            }
            for(const button of buttons) button.visible = true;
            const name = new TextNode(category, scaleF, new Vec2(left + catX + 16 * scaleF, top - 13 * scaleF));
            renderList.push(name);

            const boundingBox = new Element(new Vec2());
            boundingBox.draw = () => {};
            boundingBox.id = 'bounding_' + category;
            boundingBox.top = -100;
            boundingBox.left = left - 8;
            boundingBox.right = furthestRight + 8;
            boundingBox.bottom = furthestBottom + 8;

            boundingBox.on('mouseexit', () => {
                const id = Element.getElementIndexById('bounding_' + category);
                if(id == null) return;
                for(const button of buttons) button.visible = false;
                renderList.splice(id, 1);
                removeFromRenderList(name);
            });
            renderList.push(boundingBox);
        });


        catX += node.width + 4 * scaleF;
        renderList.push(node);
    }

    let toolSizeDrawable;
    const toolSizeText = new TextNode('Tool Strength', 1.8, new Vec2(left + 4 * scaleF, top + 2 * scaleF * 1.8));
    toolSizeText.visible = false;
    const toolSize = new Element(new Vec2());
    toolSize.id = 'tool_areaOfEffect';
    toolSize.right = left - 2;
    toolSize.left = toolSize.right - scaleF * 18 - 5;
    toolSize.top = top;
    toolSize.bottom = top + scaleF * 18;
    toolSize.draw = (ctx) => {
        toolSizeDrawable.drawAt(ctx, new Vec2(left - 3 * scaleF - scaleF * 18, top));
    }
    toolSize.on('mouseenter', () => {
        document.body.style.cursor = 'pointer';
        toolSizeText.visible = true;
    });
    toolSize.on('mouseexit', () => {
        document.body.style.cursor = 'default'
        toolSizeText.visible = false;
    });
    toolSize.on('mousedown', e => {

        let size;
        if(e.button == 0) {
            switch(areaOfEffect) {
                case 0 : areaOfEffect = 3;   size = 0.7142857142857143; break;
                case 3 : areaOfEffect = 5;   size = 1.4285714285714286; break;
                case 5 : areaOfEffect = 7;   size = 2.142857142857143; break;
                case 7 : areaOfEffect = 10;  size = 2.857142857142857; break;
                case 10 : areaOfEffect = 15; size = 3.5714285714285716; break;
                case 15 : areaOfEffect = 30; size = 4.285714285714286; break;
                case 30 : areaOfEffect = 50; size = 5; break;
                case 50 : areaOfEffect = 0;  size = 0; break;
            }
        } else {
            switch(areaOfEffect) {
                case 0 : areaOfEffect = 50;  size = 5; break;
                case 3 : areaOfEffect = 0;   size = 0; break;
                case 5 : areaOfEffect = 3;   size = 0.7142857142857143; break;
                case 7 : areaOfEffect = 5;   size = 1.4285714285714286; break;
                case 10 : areaOfEffect = 7;  size = 2.142857142857143; break;
                case 15 : areaOfEffect = 10; size = 2.857142857142857; break;
                case 30 : areaOfEffect = 15; size = 3.5714285714285716; break;
                case 50 : areaOfEffect = 30; size = 4.285714285714286; break;
            }
        }

        toolSizeDrawable = new Drawable([
            0, 0,
            0, 10,
            10, 10,
            10, 0,

            5 + size, 5,
            5, 5 + size,
            5 - size, 5,
            5, 5 - size,

            5 + size, 5 + size,
            5 - size, 5 + size,
            5 - size, 5 - size,
            5 + size, 5 - size
        ], [
            [0, 1],
            [1, 2],
            [2, 3],
            [3, 0],

            [4, 5, 8],
            [5, 6, 9],
            [6, 7, 10],
            [7, 4, 11]
        ], scaleF * 1.8)
    });
    renderList.push(toolSize, toolSizeText);
    toolSize.onmousedown({button: 2});
    toolSize.onmousedown({button: 0});


    let toolY = 21 * scaleF * 2;
    let _i = 0;
    for(const tool of toolList) {
        const toolNode = new TextNode(tool.symbol, scaleF * 1.8, new Vec2(left - 2 * scaleF, top + toolY), 'right');
        tool.node = toolNode;
        let i = _i;

        for(let k = 0; k < 2; ++k) {
            if(tools[k] instanceof tool.constructor) {
                if(tools[k] instanceof LineTool) tools[k] = new LineTool();
                toolNode.clr = toolColors[k];
                tools[k].id = i;
            }
        }

        const name = new TextNode(tool.name, scaleF, new Vec2(left + 4 * scaleF, top + toolY + 3 * scaleF * 1.8));
        name.visible = false;
        renderList.push(name);

        toolNode.on('mouseenter', () => {
            document.body.style.cursor = 'pointer';
            name.visible = true;
        });
        toolNode.on('mouseexit', () => {
            document.body.style.cursor = 'default'
            name.visible = false;
        });
        toolNode.on('mousedown', e => {
            const button = e.button == 0 ? 0 : 1;
            const opposite = +!button; 

            if(!tools[button] || tools[button] instanceof tool.constructor) return;
            else if(tools[opposite] instanceof tool.constructor) {
                tools[opposite] = tools[button];
                if(typeof tools[opposite].id == 'number') toolList[tools[opposite].id].node.clr = toolColors[opposite];
                tools[button] = new tool.constructor();
                tools[button].id = i;
                toolList[i].node.clr = toolColors[button];
            } else {
                if(typeof tools[button].id == 'number') delete toolList[tools[button].id].node.clr;
                tools[button] = new tool.constructor();
                tools[button].id = i;
                toolList[i].node.clr = toolColors[button];
            }
        });
        renderList.push(toolNode);
        toolNode.id = 'tool_' + tool.name;
        toolY += 21 * scaleF;

        _i += 1;
    }

    toolY += 21 * scaleF * 1;

    for(const control of controls) {
        // GitHub Pages is static and cannot handle the POST used to share states.
        if(isGitHubPages && control.name == 'share state') continue;
        const symbol = control.name == 'pause' && paused ? '' : control.symbol;
        const label = control.name == 'pause' && paused ? 'RESUME' : control.name;
        const controlNode = new TextNode(symbol, scaleF * 1.8, new Vec2(left - 2 * scaleF, top + toolY), 'right');
        const name = new TextNode(label, scaleF, new Vec2(left + 4 * scaleF, top + toolY + 3 * scaleF * 1.8));
        name.visible = false;
        controlNode.on('mouseenter', () => {
            document.body.style.cursor = 'pointer';
            name.visible = true;
        });
        controlNode.on('mouseexit', () => {
            document.body.style.cursor = 'default'
            name.visible = false;
        });
        controlNode.on('mousedown', () => {
            // Only scene changes wait for GPU readback; file pickers and downloads need the click.
            if(control.mutates) mutateSimulation(() => control.callback(controlNode, name));
            else control.callback(controlNode, name);
        })
        renderList.push(controlNode, name);
        controlNode.id = 'control_' + control.name;
        toolY += 21 * scaleF;
        if(control.name == 'resize') toolY += 21 * scaleF;
    }

    infoNode = new TextNode('-1x, -1y, 0.2°C, VOID', scaleF, new Vec2(right - 8, top - 13 * scaleF), 'right');
    renderList.push(infoNode);

    const rendererLabel = renderer.isWebGPU ? 'GPU WEBGPU' : 'CPU CANVAS2D';
    const rendererDescription = `${renderer.isWebGPU ? 'WEBGPU' : 'CANVAS2D'} RENDERING - FLUID ${wasm.exports.getFluidSize()}²`;
    const rendererBadge = new TextNode(rendererLabel, scaleF * 0.65, new Vec2((left + right) / 2, bottom + 4 * scaleF), 'center');
    rendererBadge.clr = renderer.isWebGPU ? '#41e1ff' : '#ffd166';
    rendererBadge.id = 'renderer_status';

    const rendererTooltip = new TextNode(rendererDescription, scaleF * 0.6, new Vec2((left + right) / 2, bottom - 14 * scaleF), 'center');
    rendererTooltipNode = rendererTooltip;
    rendererTooltip.clr = rendererBadge.clr;
    rendererTooltip.visible = false;
    rendererBadge.on('mouseenter', () => {
        document.body.style.cursor = 'pointer';
        rendererTooltip.visible = true;
    });
    rendererBadge.on('mouseexit', () => {
        document.body.style.cursor = 'default';
        rendererTooltip.visible = false;
    });
    renderList.push(rendererBadge, rendererTooltip);

    const plopNode = new TextNode('plop', scaleF, new Vec2(left + 8, bottom + 4 * scaleF));
    plopNode.on('mouseenter', () => document.body.style.cursor = 'pointer');
    plopNode.on('mouseexit', () => document.body.style.cursor = 'default');
    plopNode.on('mousedown', () => window.open('https://github.com/Caltrop256/plop'));
    renderList.push(plopNode);
    const caltropDevNode = new TextNode('caltrop.dev', scaleF, new Vec2(right - 8, bottom + 4 * scaleF), 'right');
    caltropDevNode.on('mouseenter', () => document.body.style.cursor = 'pointer');
    caltropDevNode.on('mouseexit', () => document.body.style.cursor = 'default');
    caltropDevNode.on('mousedown', () => window.open('https://caltrop.dev/'));
    renderList.push(caltropDevNode);

    const border = new Drawable([
        left, top,
        right, top,
        right, bottom,
        left, bottom
    ], [
        [0, 1],
        [1, 2],
        [2, 3],
        [3, 0]
    ], 1);
    const genEl = new Element(new Vec2());
    genEl.draw = ctx => {
        if(paused) ctx.strokeStyle = '#ff0000';
        border.drawAt(ctx, new Vec2());
        ctx.strokeStyle = '#ffffff';
    }
    renderList.push(genEl);

    renderList[Element.getElementIndexById('cat_' + categorySelected)].clr = toolColors[0];
}

function createView(type, variable, length, isPointer = false) {
    const ptr = wasm.exports[variable].value
    const buf = new window[type + 'Array'](
        wasm.exports.memory.buffer,
        isPointer ? new Uint32Array(wasm.exports.memory.buffer, ptr, 1)[0] : ptr,
        length || 1
    );
    return buf;
}

void async function main() {
    fetch('sim.wasm')
    .then(r => r.arrayBuffer())
    .then(bytes => WebAssembly.instantiate(bytes, {
        env: {
            log: console.log,
            cos: Math.cos,
            sin: Math.sin,
            atan2: Math.atan2,
        }
    }))
    .then(async ({instance}) => {
        wasm = instance;
        renderer = await createRenderer(canvas);
        if(renderer.canvas && renderer.canvas !== canvas) canvas = renderer.canvas;
        window.plopRenderer = renderer.isWebGPU ? 'webgpu' : 'canvas2d';
        const seed = new Uint32Array(6);
        crypto.getRandomValues(seed);
        wasm.exports.seed(...seed);
        readEnumArray();
        elementInBrush = lookup['SAND'].id;
        generateFavicon(catSymbols[2]);
        constructUI(renderList);
        const match = location.pathname.match(/([a-zA-Z0-9_\-]{22,22})\/$/);
        if(match) {
            const id = match[1];
            fetch('./plopstate.emb?f=' + encodeURIComponent(id))
            .then(res => {
                if(res.ok) {
                    res.arrayBuffer().then(buffer => {
                        if(buffer.byteLength) {
                            const arr = new Uint8Array(buffer);
                            if(importData(arr)) {
                                state = arr;
                                renderList[Element.getElementIndexById('control_pause')].onmousedown();
                            } else setSize(4);
                        } else setSize(4);
                        loop();
                    });
                } else {
                    setSize(4);
                    loop();
                }
            }).catch(err => {
                console.error('Failed to load shared state:', err);
                setSize(4);
                loop();
            });
        } else {
            setSize(4);
            loop();
        }
    })
}();

async function loop() {
    const frameStart = profilingEnabled ? performance.now() : 0;
    const frameInterval = profilingPreviousFrameStart ? frameStart - profilingPreviousFrameStart : 0;
    profilingPreviousFrameStart = frameStart;
    applyPendingSimulationActions();
    eventhandler.tick();

    applyPendingCanvasResize();

    refreshMemoryViews();

    const drawStart = profilingEnabled ? performance.now() : 0;
    if(renderer.isWebGPU) wasm.exports.prepareGPUFrame();
    else wasm.exports.draw();
    const drawEnd = profilingEnabled ? performance.now() : 0;
    if(!paused) {
        if(renderer.isWebGPU) {
            simulationBusy = true;
            try {
                if(renderer.lost) throw new Error('WebGPU device lost');
                wasm.exports.tickGPUFluid();
                refreshMemoryViews();
                const density = await renderer.stepFluid(fluidDensity, fluidVelocityX, fluidVelocityY);
                refreshMemoryViews();
                fluidDensity.set(density);
            } catch(error) {
                console.warn('WebGPU step failed; falling back to Canvas 2D.', error);
                if(typeof recordDebug === 'function') recordDebug('webgpu-fallback', String(error));
                renderer = new Canvas2DRenderer(canvas);
                if(renderer.canvas && renderer.canvas !== canvas) canvas = renderer.canvas;
                wasm.exports.draw();
            } finally {
                simulationBusy = false;
            }
        } else wasm.exports.tick();
    }
    refreshMemoryViews();
    const tickEnd = profilingEnabled ? performance.now() : 0;
    try {
        renderer.present(imageData, renderBaseData, renderTemperatureData);
    } catch(error) {
        if(renderer.isWebGPU) {
            console.warn('WebGPU present failed; falling back to Canvas 2D.', error);
            renderer = new Canvas2DRenderer(canvas);
            if(renderer.canvas && renderer.canvas !== canvas) canvas = renderer.canvas;
            wasm.exports.draw();
            refreshMemoryViews();
            renderer.present(imageData, renderBaseData, renderTemperatureData);
        } else throw error;
    }

    if(profilingEnabled) {
        profilingTotals.draw += drawEnd - drawStart;
        profilingTotals.tick += tickEnd - drawEnd;
        profilingTotals.blit += performance.now() - tickEnd;
        profilingTotals.work += performance.now() - frameStart;
        if(frameInterval) {
            profilingTotals.frame += frameInterval;
            profilingFrameIntervals += 1;
        }
        profilingSamples += 1;

        if(profilingSamples === profilingWindow) {
            const frameMs = profilingTotals.frame / profilingFrameIntervals;
            window.plopPerformance = {
                samples: profilingSamples,
                frameMs,
                fps: 1000 / frameMs,
                workMs: profilingTotals.work / profilingSamples,
                drawMs: profilingTotals.draw / profilingSamples,
                tickMs: profilingTotals.tick / profilingSamples,
                blitMs: profilingTotals.blit / profilingSamples
            };
            profilingSamples = 0;
            profilingFrameIntervals = 0;
            profilingTotals = {frame: 0, work: 0, draw: 0, tick: 0, blit: 0};
        }
    }

    const explosionPower = wasm.exports.getFrameExplosionPower();
    if(explosionPower > frameExplosionPower) frameExplosionPower = explosionPower;
    requestAnimationFrame(loop);
}

function generateFavicon(glyph) {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.canvas.width = 32;
    ctx.canvas.height = 32;
    ctx.strokeStyle = '#ffffff';
    Glyph.create(glyph, 3, new Vec2()).drawAt(ctx, new Vec2(1, 1));
    document.getElementById('favicon').href = ctx.canvas.toDataURL('image/png', 10);
}
