#include "main.h"
#include "fluidsim.h"
#include "elements/elements.h"
#include "elements/subatomics.h"
#include "walloc.h"
#include "random.h"
#include "scene.h"

export U32 *imageData;
export U32 *renderBaseData;
export F32 *renderTemperatureData;
_Bool voidDelete = 1;

U8 g_tick;
_Bool gpuCellTemperatureReady = 0;
Cell *cells;
U16 width = 0;
U16 height = 0;
ElementInfo elementLookup[type_length];
Element *updatingElement = NULL;

F32 FSCALE;

export void changeScene(U8 scene) {
    if(!cells || !fluid.density) return;
    if(scene > SCENES) scene = 0;
    U32 fi = (U32)fluid.size * (U32)fluid.size;
    while(fi-->0) {
        fluid.density[fi] = 5.0f;
        fluid.vx[fi] = 0.0f;
        fluid.vy[fi] = 0.0f;
    }
    U32 ci = (U32)width * (U32)height;
    while(ci --> 0) {
        cells[ci].temperature = 5.0f;
    }
    clearSubatomics();
    scenes[scene ? scene - 1 : randomU8() % SCENES]();
}

export void setSizeWithFluid(U16 w, U16 h, _Bool voidScene, U16 fluidSize) {
    if(w == 0 || h == 0 || fluidSize == 0) return;
    uint64_t len64 = (uint64_t)w * (uint64_t)h;
    if(len64 > ((uint64_t)((size_t)-1)) / sizeof(Cell)) return;
    U32 len = (U32)len64;

    if(!width) {
        fluid.dt = 0.0005f;
        fluid.diff = 0.1f;
        fluid.visc = 0.000000000002f;
        setup_cells();
    }

    U32 *newImageData = (U32 *)malloc((size_t)len * sizeof(U32));
    U32 *newRenderBaseData = (U32 *)malloc((size_t)len * sizeof(U32));
    F32 *newRenderTemperatureData = (F32 *)malloc((size_t)len * sizeof(F32));
    Cell *newCells = (Cell *)malloc((size_t)len * sizeof(Cell));
    if(!newImageData || !newRenderBaseData || !newRenderTemperatureData || !newCells) {
        free(newImageData);
        free(newRenderBaseData);
        free(newRenderTemperatureData);
        free(newCells);
        return;
    }

    if(!configureFluid(fluidSize)) {
        free(newImageData);
        free(newRenderBaseData);
        free(newRenderTemperatureData);
        free(newCells);
        return;
    }

    if(width) {
        U32 oldLen = (U32)width * (U32)height;
        while(oldLen --> 0) {
            if(cells[oldLen].el) free(cells[oldLen].el);
        }
        free(cells);
        free(imageData);
        free(renderBaseData);
        free(renderTemperatureData);
    }

    width = w;
    height = h;
    imageData = newImageData;
    renderBaseData = newRenderBaseData;
    renderTemperatureData = newRenderTemperatureData;
    cells = newCells;

    U16 N = fluid.size;
    FSCALE = (F32)w / (F32)N;
    F32 hFScale = FSCALE * 0.5f;

    U32 i = 0;
    for(U16 y = 0; y < height; ++y) {
        I32 fy0 = (I32)(((F32)y - hFScale) / FSCALE);
        I32 fy1 = (I32)(((F32)y + FSCALE) / FSCALE);
        if(((F32)y - hFScale) < 0.0f) fy0 = 0;
        fy0 = CLAMP(fy0, 0, (I32)N - 1);
        fy1 = CLAMP(fy1, 0, (I32)N - 1);

        for(U16 x = 0; x < width; ++x) {
            cells[i].x = x;
            cells[i].y = y;
            cells[i].cellInd = i;
            cells[i].el = NULL;
            cells[i].temperature = 5.0f;

            I32 fx0 = (I32)(((F32)x - hFScale) / FSCALE);
            I32 fx1 = (I32)(((F32)x + FSCALE) / FSCALE);
            if(((F32)x - hFScale) < 0.0f) fx0 = 0;
            fx0 = CLAMP(fx0, 0, (I32)N - 1);
            fx1 = CLAMP(fx1, 0, (I32)N - 1);

            cells[i].fluidNodes[0] = (U32)fy0 * N + (U32)fx0;
            cells[i].fluidNodes[1] = (U32)fy0 * N + (U32)fx1;
            cells[i].fluidNodes[2] = (U32)fy1 * N + (U32)fx0;
            cells[i].fluidNodes[3] = (U32)fy1 * N + (U32)fx1;

            F32 maxDist = 0.0f;
            F32 minDist = 1e30f;
            cells[i].fluidInd = cells[i].fluidNodes[0];
            for(U8 j = 0; j < 4; ++j) {
                F32 fx = (F32)(cells[i].fluidNodes[j] % N) * FSCALE;
                F32 fy = (F32)(cells[i].fluidNodes[j] / N) * FSCALE;
                F32 dx = fx - (F32)x;
                F32 dy = fy - (F32)y;
                F32 distSq = dx * dx + dy * dy;

                cells[i].fluidNodeWeights[j] = distSq;
                if(distSq > maxDist) {
                    maxDist = distSq;
                }
                if(distSq < minDist) {
                    minDist = distSq;
                    cells[i].fluidInd = cells[i].fluidNodes[j];
                }
            }

            for(U8 j = 0; j < 4; ++j) {
                cells[i].fluidNodeWeights[j] = 1.0f - cells[i].fluidNodeWeights[j] / (maxDist + 1.0f);
            }
            i += 1;
        }
    }

    changeScene(voidScene ? 1 : 0);
}

export void setSize(U16 w, U16 h, _Bool voidScene) {
    U16 fluidSize = w >= 1200 ? 300 : w >= 600 ? 150 : 75;
    setSizeWithFluid(w, h, voidScene, fluidSize);
}

static void tickCellBody(Cell *cell) {
    ElementType type = cell->el == NULL ? EMPTY : cell->el->type;

    if(!gpuCellTemperatureReady) {
        APPROACH(cell->temperature, fluid.density[cell->fluidNodes[3]], cell->fluidNodeWeights[3]);
        APPROACH(cell->temperature, fluid.density[cell->fluidNodes[2]], cell->fluidNodeWeights[2]);
        APPROACH(cell->temperature, fluid.density[cell->fluidNodes[1]], cell->fluidNodeWeights[1]);
        APPROACH(cell->temperature, fluid.density[cell->fluidNodes[0]], cell->fluidNodeWeights[0]);
    }

    if(type > EMPTY)  {
        if(cell->el->tick != g_tick) return;
        Element *el = cell->el;
        ElementInfo *info = &elementLookup[type];
        I16 sx = cell->x;
        I16 sy = cell->y;
        cell->el->tick += 1;

        if(info->conductive || el->electricityState) {
            if(!el->electricityState) {
                Cell *neighbors[8];
                getMooreNeighborhood(cell, neighbors);
                for(U8 i = 0; i < 8; ++i) {
                    if(neighbors[i] && neighbors[i]->el && neighbors[i]->el->electricityState == 2) {
                        if(neighbors[i]->el->type == CONVEYER) {
                            if(type == CONVEYER) el->electricityState = 1;
                        } else el->electricityState = 1;
                        break;
                    }
                }
            } else el->electricityState += 1;
        }

        F32 fvx = fluid.vx[cell->fluidInd];
        F32 fvy = fluid.vy[cell->fluidInd];

        if(info->state != s_UNKNOWN && fvx * fvx + fvy * fvy >= info->weight * info->weight) {
            cell->el->sbpx += fvx - (info->weight * SIGN(fvx));
            cell->el->sbpy += fvy - (info->weight * SIGN(fvy));
        }

        if(info->weight) {
            fluid.vx[cell->fluidInd] -= info->weight * SIGN(fvx) * 0.0002;
            fluid.vy[cell->fluidInd] -= info->weight * SIGN(fvy) * 0.0002;
        }

        I16 mx = 0, my = 0;

        if(info->attempt && (ABS(cell->el->sbpx) >= 1 || ABS(cell->el->sbpy) >= 1)) {
            if(info->dontLimitSubPixelMovementSpeed) {
                mx = (I16)cell->el->sbpx;
                my = (I16)cell->el->sbpy;
            } else {
                mx = MAX(-8, MIN(8, (I16)cell->el->sbpx));
                my = MAX(-8, MIN(8, (I16)cell->el->sbpy));
            }

            if(!mx) {
                moveVertically(cell, my, info->attempt);
            } else if(!my) {
                moveHorizontally(cell, mx, info->attempt);
            } else {
                lineMove(cell->x, cell->y, cell->x + mx, cell->y + my, info->attempt);
            }
            if(!el->cell) return;
            cell = el->cell;
        }

        if(info->handler) info->handler(cell->el, cell, cell->x, cell->y);
        if(!el->cell) return;

        if(mx || my) {
            el->sbpx -= mx;
            el->sbpy -= my;
        }

        cell = el->cell;
        if(info->weight) {
            I32 dirX = (I32)cell->x - (I32)sx;
            I32 dirY = (I32)cell->y - (I32)sy;
            if(dirX > 0) {
                APPROACHIFLESS(fluid.vx[cell->fluidInd], info->weight * 1.1f, 1.0f / (F32)(dirX + 1));
            } else if(dirX < 0) {
                APPROACHIFMORE(fluid.vx[cell->fluidInd], info->weight * -1.1f, 1.0f / (F32)(-dirX + 1));
            }
            if(dirY > 0) {
                APPROACHIFLESS(fluid.vy[cell->fluidInd], info->weight * 1.1f, 1.0f / (F32)(dirY + 1));
            } else if(dirY < 0) {
                APPROACHIFMORE(fluid.vy[cell->fluidInd], info->weight * -1.1f, 1.0f / (F32)(-dirY + 1));
            }
        }

        if(info->state == s_SOLID && !info->temp.flammable && cell->temperature >= 500.0f) {
            el->scorched = 1;
        }

        if(!info->isStatic) {
            switch(info->state) {
                case s_LIQUID :
                    APPROACHIFLESS(el->sbpy, 100, 0.99);
                    break;
                case s_SOLID :
                    APPROACHIFLESS(el->sbpy, 100, 0.98);
                    break;
            }  
        }

        APPROACHIFMORE(fluid.density[cell->fluidInd], cell->temperature, 1 - (info->temp.insolation));
    } else {
        if(cell->x == 0 || cell->y == 0 || cell->x == width - 1 || cell->y == height - 1) {
            APPROACH(fluid.density[cell->fluidInd], 5.0f, 0.999);
        }
    }
}

void tickCell(Cell *cell) {
    updatingElement = cell->el;
    tickCellBody(cell);
    /* freeCell marks a removed element, but callbacks may still read it. */
    if(updatingElement && !updatingElement->cell) free(updatingElement);
    updatingElement = NULL;
}

void loopThroughAllCells() {
    U32 i = width * height;
    U16 y = height;
    while(y-->0) {
        if(randomBool()) {
            U16 x = width;
            while(x-->0) {
                i -= 1;
                tickCell(&cells[i]);
            }
        } else {
            i -= width;
            for(U16 x = 0; x < width; ++x) tickCell(&cells[i + x]);
        }
    }
}

export void tick() {
    explosionPower = 0;
    tickSubatomics();
    loopThroughAllCells();
    loopThroughAllCells();
    stepFluid();
    g_tick += 1;
}


void line(I32 x0, I32 y0, I32 x1, I32 y1, U32 clr) {
    I32 dx = ABS(x1 - x0), sx = x0 < x1 ? 1 : -1;
    I32 dy = -ABS(y1 - y0), sy = y0 < y1 ? 1 : -1;
    I32 err = dx + dy, e2;

    for(;;) {
        if(y0 < 0 || y0 >= (I32)height || x0 < 0 || x0 >= (I32)width) break;
        imageData[(U32)y0 * (U32)width + (U32)x0] |= clr;
        if(x0 == x1 && y0 == y1) break;
        e2 = 2 * err;
        if(e2 >= dy) { err += dy; x0 += sx; }
        if(e2 <= dx) { err += dx; y0 += sy; }
    }
}

export void draw() {
    U32 i = width * height;
    while(i --> 0) {
        imageData[i] = 0xff << 24;
        Element *el = cells[i].el;
        if(el) {
            Color clr;
            switch(el->type) {
                case DEBRIS :
                    if(el->r0 > EMPTY && el->r0 < type_length) {
                        clr = elementLookup[el->r0].colors[el->color & 7];
                        break;
                    }
                    clr = elementLookup[el->type].colors[el->color & 7];
                    break;
                case PUMP :
                    if(el->r0 > EMPTY && el->r0 < type_length) {
                        clr = elementLookup[el->r0].colors[el->rv & 7];
                        break;
                    }
                default : 
                    clr = elementLookup[el->type].colors[el->color];
                    break;
            }
            if(el->electricityState == 1) imageData[i] |= 0x00ffff;
            else if(!el->scorched) imageData[i] |= clr.value;
            else imageData[i] |= (clr.r & 63) | ((clr.g & 63) << 8) | ((clr.b & 63) << 16);
        }

        F32 temperature = cells[i].temperature;

        if(temperature >= 0) {
            temperature *= 0.5;
            if(temperature >= 50 && temperature < 130) temperature = 50;
            else if(temperature >= 130) temperature -= 80;
            imageData[i] |= (U8)MIN(255, temperature);
        } else imageData[i] |= ((U8)MIN(255, temperature * -4)) << 16;
    }
    /*
     * The wind vectors live on the much smaller fluid grid.  Sampling that
     * grid directly avoids a second O(width * height) traversal just to draw
     * an overlay, while retaining the previous roughly 10-pixel spacing.
     */
    U16 fluidStep = MAX(1, (U16)(10.0f / FSCALE));
    for(U16 fy = 0; fy < fluid.size; fy += fluidStep) {
        for(U16 fx = 0; fx < fluid.size; fx += fluidStep) {
            U32 fluidInd = fy * fluid.size + fx;
            F32 fvx = fluid.vx[fluidInd] * 0.5f;
            F32 fvy = fluid.vy[fluidInd] * 0.5f;

            if(ABS(fvx) >= 1 || ABS(fvy) >= 1) {
                U16 x = MIN(width - 1, (U16)((fx + 0.5f) * FSCALE));
                U16 y = MIN(height - 1, (U16)((fy + 0.5f) * FSCALE));
                U8 val = MIN(255, (fvx * fvx + fvy * fvy));
                Color clr = {.a = 0xff, .r = val, .g = val, .b = val};
                line((I32)x, (I32)y, (I32)((F32)x + fvx), (I32)((F32)y + fvy), clr.value);
            }
        }
    }

    drawSubatomics(imageData, 0xff000000);
}

/* GPU bit 24 marks particles whose colour replaces temperature compositing. */
void drawSubatomics(U32 *pixels, U32 replacementFlag) {
    const U32 colors[7] = {0x0000ff, 0x00a5ff, 0x00ffff, 0x008000, 0xff0000, 0x82004b, 0xee82ee};
    for(Subatomic *node = rootSA; node; node = node->next) {
        if(node->x < 0 || node->y < 0 || node->x >= width || node->y >= height) continue;
        U32 ind = (U16)node->y * width + (U16)node->x;
        if(node->waveLength == 0xff) pixels[ind] = replacementFlag | colors[0];
        else if(node->waveLength == 0xfe) pixels[ind] = replacementFlag | 0x0dd061;
        else if(node->waveLength < 7) pixels[ind] |= colors[node->waveLength];
    }
}

void *memcpy(void *dest, const void *src, unsigned long s) {
    char *csrc = (char *)src;
    char *cdest = (char *)dest;
    while(s --> 0) cdest[s] = csrc[s];
    return dest;
}

/* Required when LLVM lowers zero-initialisation loops without libc. */
__attribute__((optnone))
void *memset(void *dest, int value, unsigned long s) {
    unsigned char *bytes = (unsigned char *)dest;
    while(s --> 0) bytes[s] = (unsigned char)value;
    return dest;
}

export void tickGPUFluid() {
    explosionPower = 0;
    tickSubatomics();
    /* Apply the fluid temperature once, then retain it for the second cell pass. */
    gpuCellTemperatureReady = 0;
    loopThroughAllCells();
    gpuCellTemperatureReady = 1;
    loopThroughAllCells();
    stepFluidVelocity();
    gpuCellTemperatureReady = 0;
    g_tick += 1;
}

/*
 * Build a compact, GPU-friendly view of the pointer-heavy cell state.  The
 * compute shader performs the temperature colour compositing and writes the
 * final RGBA texture, while Canvas2D keeps using draw() above.
 */
export void prepareGPUFrame() {
    U32 i = width * height;
    while(i --> 0) {
        U32 base = 0;
        Element *el = cells[i].el;
        if(el) {
            Color clr;
            switch(el->type) {
                case DEBRIS :
                    if(el->r0 > EMPTY && el->r0 < type_length) {
                        clr = elementLookup[el->r0].colors[el->color & 7];
                        break;
                    }
                    clr = elementLookup[el->type].colors[el->color & 7];
                    break;
                case PUMP :
                    if(el->r0 > EMPTY && el->r0 < type_length) {
                        clr = elementLookup[el->r0].colors[el->rv & 7];
                        break;
                    }
                default :
                    clr = elementLookup[el->type].colors[el->color];
                    break;
            }
            if(el->electricityState == 1) base = 0x00ffff;
            else if(!el->scorched) base = clr.value & 0x00ffffff;
            else base = (clr.r & 63) | ((clr.g & 63) << 8) | ((clr.b & 63) << 16);
        }
        renderBaseData[i] = base;
        renderTemperatureData[i] = cells[i].temperature;
    }
    drawSubatomics(renderBaseData, 0x01000000);
}
