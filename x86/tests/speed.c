// Four small programs of the trial's kind, each timed inside: speed <name> <times>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#define R(x, n) (((x) >> (n)) | ((x) << (32 - (n))))
static uint32_t K[64], H[8];
static void block(const uint8_t *p) { uint32_t w[64], v[8]; for (int i = 0; i < 16; i++) w[i] = p[4 * i] << 24 | p[4 * i + 1] << 16 | p[4 * i + 2] << 8 | p[4 * i + 3];
  for (int i = 16; i < 64; i++) w[i] = w[i - 16] + (R(w[i - 15], 7) ^ R(w[i - 15], 18) ^ (w[i - 15] >> 3)) + w[i - 7] + (R(w[i - 2], 17) ^ R(w[i - 2], 19) ^ (w[i - 2] >> 10));
  memcpy(v, H, 32); for (int i = 0; i < 64; i++) { uint32_t t = v[7] + (R(v[4], 6) ^ R(v[4], 11) ^ R(v[4], 25)) + ((v[4] & v[5]) ^ (~v[4] & v[6])) + K[i] + w[i], u = (R(v[0], 2) ^ R(v[0], 13) ^ R(v[0], 22)) + ((v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2])); memmove(v + 1, v, 28); v[4] += t; v[0] = t + u; } for (int i = 0; i < 8; i++) H[i] += v[i]; }
static uint64_t sha(int n) { static uint8_t b[65536]; for (int i = 0; i < 64; i++) K[i] = (uint32_t)(fabs(sin(i + 1)) * 4294967296.0); for (int k = 0; k < n; k++) for (int i = 0; i < 65536; i += 64) block(b + i); return H[0]; }
static int cmp(const void *a, const void *b) { return (*(int *)a > *(int *)b) - (*(int *)a < *(int *)b); }
static uint64_t sorts(int n) { int m = 200000; int *v = malloc(m * 4); uint64_t r = 0; for (int k = 0; k < n; k++) { uint32_t x = 7 + k; for (int i = 0; i < m; i++) { x = x * 1664525 + 1013904223; v[i] = x >> 1; } qsort(v, m, 4, cmp); r += v[m / 2]; } return r; }
static uint64_t nbody(int n) { double p[5][3], v[5][3], m[5]; for (int i = 0; i < 5; i++) { m[i] = 1.0 / (i + 1); for (int j = 0; j < 3; j++) { p[i][j] = i * 3 + j; v[i][j] = (i - j) * .01; } }
  for (int s = 0; s < n * 10000; s++) { for (int i = 0; i < 5; i++) for (int j = i + 1; j < 5; j++) { double d[3], q = 0; for (int k = 0; k < 3; k++) { d[k] = p[i][k] - p[j][k]; q += d[k] * d[k]; } double g = .001 / (q * sqrt(q)); for (int k = 0; k < 3; k++) { v[i][k] -= d[k] * m[j] * g; v[j][k] += d[k] * m[i] * g; } } for (int i = 0; i < 5; i++) for (int k = 0; k < 3; k++) p[i][k] += .001 * v[i][k]; } return (uint64_t)(int64_t)(p[0][0] * 1e9); }
static uint64_t vm(int n) { static const uint8_t code[] = {1, 0, 2, 1, 3, 4, 5, 6, 2, 7, 8, 0}; uint64_t a = 1, b = 2, c = 0; long left = n * 1000000L; int pc = 0; while (left--) switch (code[pc++]) { case 0: pc = 0; break; case 1: a += b; break; case 2: b ^= a >> 3; break; case 3: c += a & 255; break; case 4: a = a * 31 + 7; break; case 5: if (c & 1) b++; break; case 6: c -= b; break; case 7: a ^= c; break; case 8: b += pc; break; } return a ^ b ^ c; }
static int fibr(int n) { return n < 2 ? n : fibr(n - 1) + fibr(n - 2); }
static uint64_t calls(int n) { uint64_t r = 0; for (int i = 0; i < n; i++) r += fibr(27); return r; }
int main(int c, char **v) { const char *w[] = {"sha256", "sort", "nbody", "vm", "calls"}; uint64_t (*f[])(int) = {sha, sorts, nbody, vm, calls}; int n[] = {200, 8, 40, 100, 100};
  for (int i = 0; i < 5; i++) if (c < 2 || !strcmp(v[1], w[i])) { int k = c > 2 ? atoi(v[2]) : n[i]; struct timespec a, b; clock_gettime(CLOCK_MONOTONIC, &a); uint64_t r = f[i](k); clock_gettime(CLOCK_MONOTONIC, &b); printf("%s %016llx\n", w[i], (unsigned long long)r); fprintf(stderr, "@ %s %.3f\n", w[i], (b.tv_sec - a.tv_sec) + (b.tv_nsec - a.tv_nsec) / 1e9); } }
