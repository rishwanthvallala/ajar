// libm, a line a function, with the first few answers in bits.
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
static uint64_t s = 88172645463325252ull;
static uint64_t rnd(void) { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s; }
#define T(name, x) { s = 88172645463325252ull; uint64_t h = 0; printf(name); for (int i = 0; i < 4000; i++) { double a = (double)(int32_t)rnd() / 1e8; double r = (double)(x); uint64_t u; memcpy(&u, &r, 8); if (i < 3) printf(" %016llx", (unsigned long long)u); h = (h ^ u) * 0x100000001b3ull; } printf(" %016llx\n", (unsigned long long)h); }
int main(void) {
  T("sin", sin(a)) T("cos", cos(a)) T("tan", tan(a)) T("asin", asin(a / 30)) T("acos", acos(a / 30)) T("atan", atan(a)) T("exp", exp(a)) T("exp2", exp2(a)) T("expm1", expm1(a)) T("log", log(fabs(a) + 1)) T("log2", log2(fabs(a))) T("log10", log10(fabs(a))) T("log1p", log1p(fabs(a)))
  T("pow", pow(fabs(a), 1.3)) T("pow2", pow(a, 3)) T("atan2", atan2(a, 2)) T("fmod", fmod(a, 0.7)) T("sinh", sinh(a)) T("cosh", cosh(a)) T("tanh", tanh(a)) T("cbrt", cbrt(a)) T("hypot", hypot(a, 3)) T("floor", floor(a)) T("ceil", ceil(a)) T("rint", rint(a)) T("round", round(a)) T("trunc", trunc(a)) T("lgamma", lgamma(a)) T("tgamma", tgamma(a)) T("erf", erf(a)) T("remainder", remainder(a, 0.3))
  T("fma", fma(a, a, -1)) T("sinf", sinf(a)) T("expf", expf(a)) T("powf", powf(fabs(a), 1.3f)) T("logf", logf(fabs(a))) T("ldexp", ldexp(a, 5)) T("nextafter", nextafter(a, 9)) T("sinl", sinl(a)) T("lrint", lrint(a)) T("sqrt", sqrt(fabs(a)))
}
