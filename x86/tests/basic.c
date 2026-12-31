// Integer, 128-bit, SSE2, conversions, strings, libm, printf: one line each, compared with a real CPU's.
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
static uint64_t s = 88172645463325252ull;
static uint64_t rnd(void) { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s; }
static uint64_t h = 14695981039346656037ull;
static void mix(uint64_t v) { for (int i = 0; i < 8; i++) { h ^= v & 255; h *= 1099511628211ull; v >>= 8; } }
static void say(const char *n) { printf("%s %016llx\n", n, (unsigned long long)h); h = 14695981039346656037ull; }
static int cmp(const void *a, const void *b) { uint32_t x = *(uint32_t *)a, y = *(uint32_t *)b; return x < y ? -1 : x > y; }
__attribute__((noinline)) static int sw(int x) { switch (x) { case 0: return 5; case 1: return 9; case 2: return x * 7; case 3: return 1; case 4: return 88; case 5: return 3; case 7: return 2; case 9: return 77; default: return -1; } }
__attribute__((noinline)) static int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
#define INTS(T, U) for (int i = 0; i < 20000; i++) { T a = (T)rnd(), b = (T)rnd(); if (i % 5 == 0) b = (T)(rnd() % 17); int k = rnd() % (sizeof(T) * 8); \
  mix((U)(a + b)); mix((U)(a - b)); mix((U)(a * b)); mix((U)(a & b)); mix((U)(a | ~b)); mix((U)(a ^ b)); mix(a < b); mix(a <= b); mix(a == b); mix(a > b); \
  mix((U)((U)a << k)); mix((U)(a >> k)); if (b && b != (T)-1) { mix((U)(a / b)); mix((U)(a % b)); } mix((U)-a); \
  T r; mix(__builtin_add_overflow(a, b, &r)); mix(__builtin_sub_overflow(a, b, &r)); mix(__builtin_mul_overflow(a, b, &r)); mix((U)(((U)a << k) | ((U)a >> ((sizeof(T) * 8 - k) & (sizeof(T) * 8 - 1))))); }
int main(void) {
  INTS(int8_t, uint8_t) say("i8"); INTS(uint8_t, uint8_t) say("u8"); INTS(int16_t, uint16_t) say("i16"); INTS(uint16_t, uint16_t) say("u16");
  INTS(int32_t, uint32_t) say("i32"); INTS(uint32_t, uint32_t) say("u32"); INTS(int64_t, uint64_t) say("i64"); INTS(uint64_t, uint64_t) say("u64");
  for (int i = 0; i < 20000; i++) { unsigned __int128 a = ((unsigned __int128)rnd() << 64) | rnd(), b = ((unsigned __int128)(rnd() >> (rnd() % 64)) << 64) | rnd(); int k = rnd() % 128;
    unsigned __int128 q = a * b, d = a / (b | 1), m = a % (b | 1), l = a << k, r = a >> k, t = a + b; mix(q); mix(q >> 64); mix(d); mix(m); mix(m >> 64); mix(l); mix(l >> 64); mix(r); mix(r >> 64); mix(t >> 64); mix(a < b); __int128 z = (__int128)a >> k; mix(z >> 64); } say("i128");
  for (int i = 0; i < 20000; i++) { uint64_t a = rnd() | 1; mix(__builtin_clzll(a)); mix(__builtin_ctzll(a)); mix(__builtin_popcountll(a)); mix(__builtin_bswap64(a)); mix(__builtin_bswap32(a)); mix(__builtin_clz((uint32_t)a)); mix(__builtin_parityll(a)); } say("bits");
  for (int i = 0; i < 20000; i++) { double a = (double)(int64_t)rnd() / 1e12, b = (double)(int32_t)rnd() / 1e4; float f = (float)a, g = (float)b; uint64_t u; uint32_t v;
#define D(x) { double t_ = (x); uint64_t u_; memcpy(&u_, &t_, 8); mix(u_); }
#define F(x) { float t_ = (x); uint32_t v_; memcpy(&v_, &t_, 4); mix(v_); }
    D(a + b) D(a - b) D(a * b) D(a / b) D(sqrt(fabs(a))) D((double)f) D(-a) D(a < b ? a : b) F(f + g) F(f - g) F(f * g) F(f / g) F((float)a) F(sqrtf(fabsf(g)))
    mix(a < b); mix(a <= b); mix(a == b); mix((int)b); mix((int64_t)a); mix((uint32_t)fabs(b)); mix((uint64_t)fabs(a)); D((double)(uint64_t)rnd()) F((float)(int64_t)rnd()) mix(lrint(b)); D(floor(a)) D(ceil(b)) } say("float");
  for (int i = 0; i < 3000; i++) { double a = (double)(int32_t)rnd() / 1e8; D(sin(a)) D(exp(a)) D(log(fabs(a) + 1)) D(pow(fabs(a), 1.3)) D(atan2(a, 2)) D(fmod(a, 0.7)) D(tanh(a)) F(sinf(a)) } say("libm");
  double nan = strtod("nan", 0); mix(nan < 1); mix(nan > 1); mix(nan == nan); mix(nan != nan); mix(!(nan >= 1)); mix(isunordered(nan, 1.0)); say("nan");
  { static uint32_t v[50000]; for (int i = 0; i < 50000; i++) v[i] = rnd(); qsort(v, 50000, 4, cmp); for (int i = 0; i < 50000; i++) mix(v[i]); say("qsort"); }
  { static uint8_t a[4096], b[4096]; for (int k = 0; k < 400; k++) { for (int i = 0; i < 4096; i++) a[i] = rnd(); int n = rnd() % 2000, o = rnd() % 60, p = rnd() % 60; memcpy(b + p, a + o, n); memmove(a + p, a + o, n); memset(b + n + p, k, o); a[n + 70] = 0; mix(strlen((char *)a)); mix(memcmp(a, b, n) > 0); mix((uintptr_t)memchr(b, 200, 4000) - (uintptr_t)b); for (int i = 0; i < 4096; i += 7) mix(a[i] + 256 * b[i]); } say("mem"); }
  { static uint16_t a[1024]; static int8_t b[1024]; static float f[1024]; static int32_t c[1024]; for (int k = 0; k < 200; k++) { for (int i = 0; i < 1024; i++) { a[i] = rnd(); b[i] = rnd(); f[i] = (int32_t)rnd() / 1e5f; c[i] = rnd(); }
      uint32_t t = 0; int u = 0, mx = -200; float w = 0; int32_t z = 0; for (int i = 0; i < 1024; i++) { t += a[i] * (a[i] >> 3); u += b[i] * 3; if (b[i] > mx) mx = b[i]; w = f[i] > w ? f[i] : w; z ^= c[i] * 77 + (c[i] >> 5); a[i] = a[i] > 900 ? a[i] - 900 : 0; f[i] = f[i] * 2.5f + c[i]; }
      mix(t); mix(u); mix(mx); F(w) mix(z); for (int i = 0; i < 1024; i += 3) { mix(a[i]); F(f[i]) } } say("vector"); }
  for (int i = -3; i < 14; i++) mix(sw(i)); mix(fib(24)); say("control");
  char buf[400]; int n = snprintf(buf, sizeof buf, "%d %5.3f %g %s %c %x %lld %e %08.2f %Lf %p", -42, 3.14159, 1e-7, "str", 'q', 0xbeefu, 1234567890123ll, 6.02e23, -2.5, 2.25L, (void *)0x1234); printf("%d %s\n", n, buf);
  printf("%.17g %.17g %g %.10f\n", 0.1, 1.0 / 3, strtod("2.2250738585072014e-308", 0), 1e15 / 7);
  char *big = malloc(1 << 22); memset(big, 7, 1 << 22); big = realloc(big, 1 << 23); mix(big[12345]); free(big); say("malloc");
  return 3;
}
