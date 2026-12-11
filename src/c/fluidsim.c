#include "main.h"
#include "fluidsim.h"
#include "elements/elements.h"
#include "walloc.h"

_Bool configureFluid(U16 size) {
    if(size == 0) return 0;
    uint64_t count64 = (uint64_t)size * (uint64_t)size;
    if(count64 > ((uint64_t)((size_t)-1)) / sizeof(F32)) return 0;
    size_t bytes = (size_t)count64 * sizeof(F32);

    F32 *ns = malloc(bytes);
    F32 *nd = malloc(bytes);
    F32 *nvx = malloc(bytes);
    F32 *nvy = malloc(bytes);
    F32 *nvx0 = malloc(bytes);
    F32 *nvy0 = malloc(bytes);
    if(!ns || !nd || !nvx || !nvy || !nvx0 || !nvy0) {
        free(ns); free(nd); free(nvx);
        free(nvy); free(nvx0); free(nvy0);
        return 0;
    }

    if(fluid.s) {
        free(fluid.s); free(fluid.density); free(fluid.vx);
        free(fluid.vy); free(fluid.vx0); free(fluid.vy0);
    }
    fluid.size = size;
    fluid.s = ns;
    fluid.density = nd;
    fluid.vx = nvx;
    fluid.vy = nvy;
    fluid.vx0 = nvx0;
    fluid.vy0 = nvy0;
    U32 count = (U32)count64;
    while(count --> 0) {
        fluid.s[count] = fluid.density[count] = 5.0f;
        fluid.vx[count] = fluid.vy[count] = fluid.vx0[count] = fluid.vy0[count] = 0.0f;
    }
    return 1;
}

void set_bnd(U8 b, F32 *x) {
    U16 N = fluid.size;
    for (int i = 1; i < N - 1; i++) {
        x[IX(i, 0  )] = b == 2 ? -x[IX(i, 1  )] : x[IX(i, 1 )];
        x[IX(i, N-1)] = b == 2 ? -x[IX(i, N-2)] : x[IX(i, N-2)];
    }
    for (int j = 1; j < N - 1; j++) {
        x[IX(0, j)] = b == 1 ? -x[IX(1, j)] : x[IX(1, j)];
        x[IX(N-1, j)] = b == 1 ? -x[IX(N-2, j)] : x[IX(N-2, j)];
    }

    x[IX(0, 0)] = 0.5f * (x[IX(1, 0)] + x[IX(0, 1)]);
    x[IX(0, N-1)] = 0.5f * (x[IX(1, N-1)] + x[IX(0, N-2)]);
    x[IX(N-1, 0)] = 0.5f * (x[IX(N-2, 0)] + x[IX(N-1, 1)]);
    x[IX(N-1, N-1)] = 0.5f * (x[IX(N-2, N-1)] + x[IX(N-1, N-2)]);
}

void lin_solve(U8 b, F32 *x, F32 *x0, F32 a, F32 c) {
    U16 N = fluid.size;
    F32 cRecip = 1.0 / c;
    for (int k = 0; k < ITER; k++) {
        for (int j = 1; j < N - 1; j++) {
            for (int i = 1; i < N - 1; i++) {
                x[IX(i, j)] =
                (x0[IX(i, j)]
                + a*(    x[IX(i+1, j)]
                +x[IX(i-1, j)]
                +x[IX(i, j+1)]
                +x[IX(i, j-1)]
                )) * cRecip;
            }
        }
    set_bnd(b, x);
    }
}

void diffuse(U8 b, F32 *x, F32 *x0, F32 diff, F32 dt) {
    U16 N = fluid.size;
    F32 a = dt * diff * (N - 2) * (N - 2);
    lin_solve(b, x, x0, a, 1 + 4 * a);
}

void project(F32 *velocX, F32 *velocY, F32 *p, F32 *div) {
    U16 N = fluid.size;
    for (int j = 1; j < N - 1; j++) {
        for (int i = 1; i < N - 1; i++) {
        div[IX(i, j)] = -0.5f*(
            velocX[IX(i+1, j)]
            -velocX[IX(i-1, j)]
            +velocY[IX(i, j+1)]
            -velocY[IX(i, j-1)]
            )/N;
        p[IX(i, j)] = 0;
        }
    }

    set_bnd(0, div); 
    set_bnd(0, p);
    lin_solve(0, p, div, 1, 4);

    for (int j = 1; j < N - 1; j++) {
        for (int i = 1; i < N - 1; i++) {
        velocX[IX(i, j)] -= 0.5f * (  p[IX(i+1, j)]
            -p[IX(i-1, j)]) * N;
        velocY[IX(i, j)] -= 0.5f * (  p[IX(i, j+1)]
            -p[IX(i, j-1)]) * N;
        }
    }
    set_bnd(1, velocX);
    set_bnd(2, velocY);
}

F64 floor(F64 num) {
    uint64_t bits = 0;
    memcpy(&bits, &num, sizeof(bits));
    /* NaN or Inf (safe under -Ofast / -ffinite-math-only) */
    if ((bits & 0x7ff0000000000000ULL) == 0x7ff0000000000000ULL) return num;
    if (num >= 4503599627370496.0 || num <= -4503599627370496.0) return num;
    int64_t n = (int64_t)num;
    F64 d = (F64)n;
    if (d == num || num >= 0.0) return d;
    else return d - 1.0;
}

void advect(U8 b, F32 *d, F32 *d0, F32 *velocX, F32 *velocY, F32 dt) {
    U16 N = fluid.size;
    F32 i0, i1, j0, j1;

    F32 dtx = dt * (N - 2);
    F32 dty = dt * (N - 2);

    F32 s0, s1, t0, t1;
    F32 tmp1, tmp2, x, y;

    F32 NF32 = N;
    F32 iF32, jF32;
    int i, j;

    for (j = 1, jF32 = 1; j < N - 1; j++, jF32++) { 
        for (i = 1, iF32 = 1; i < N - 1; i++, iF32++) {
        tmp1 = dtx * velocX[IX(i, j)];
        tmp2 = dty * velocY[IX(i, j)];
        x    = iF32 - tmp1; 
        y    = jF32 - tmp2;

        if (x < 0.5f) x = 0.5f;
        if (x > NF32 - 1.5f) x = NF32 - 1.5f;
        i0 = floor(x);
        i1 = i0 + 1.0f;
        if (y < 0.5f) y = 0.5f;
        if (y > NF32 - 1.5f) y = NF32 - 1.5f;
        j0 = floor(y);
        j1 = j0 + 1.0f; 

        s1 = x - i0; 
        s0 = 1.0f - s1; 
        t1 = y - j0; 
        t0 = 1.0f - t1;

        int i0i = (int)(i0);
        int i1i = (int)(i1);
        int j0i = (int)(j0);
        int j1i = (int)(j1);

        d[IX(i, j)] = 
            s0 * (t0 * d0[IX(i0i, j0i)] + t1 * d0[IX(i0i, j1i)]) +
            s1 * (t0 * d0[IX(i1i, j0i)] + t1 * d0[IX(i1i, j1i)]);
        }
    }

    set_bnd(b, d);
}

void stepFluid(void) {    
    diffuse(1, fluid.vx0, fluid.vx, fluid.visc, fluid.dt);
    diffuse(2, fluid.vy0, fluid.vy, fluid.visc, fluid.dt);

    project(fluid.vx0, fluid.vy0, fluid.vx, fluid.vy);

    advect(1, fluid.vx, fluid.vx0, fluid.vx0, fluid.vy0, fluid.dt);
    advect(2, fluid.vy, fluid.vy0, fluid.vx0, fluid.vy0, fluid.dt);

    project(fluid.vx, fluid.vy, fluid.vx0, fluid.vy0);

    diffuse(0, fluid.s, fluid.density, fluid.diff, fluid.dt);
    advect(0, fluid.density, fluid.s, fluid.vx, fluid.vy, fluid.dt);
}

/* WebGPU performs density diffusion/advection; velocity remains on the CPU. */
export void stepFluidVelocity(void) {
    diffuse(1, fluid.vx0, fluid.vx, fluid.visc, fluid.dt);
    diffuse(2, fluid.vy0, fluid.vy, fluid.visc, fluid.dt);
    project(fluid.vx0, fluid.vy0, fluid.vx, fluid.vy);
    advect(1, fluid.vx, fluid.vx0, fluid.vx0, fluid.vy0, fluid.dt);
    advect(2, fluid.vy, fluid.vy0, fluid.vx0, fluid.vy0, fluid.dt);
    project(fluid.vx, fluid.vy, fluid.vx0, fluid.vy0);
}

export F32 *getFluidDensityBuffer(void) { return fluid.density; }
export F32 *getFluidVelocityXBuffer(void) { return fluid.vx; }
export F32 *getFluidVelocityYBuffer(void) { return fluid.vy; }
export U16 getFluidSize(void) { return fluid.size; }

FluidSim fluid;
