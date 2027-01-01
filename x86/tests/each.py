#!/usr/bin/env python3
"""Writes a C program that does each instruction, one form at a time, on many inputs, and
prints a hash of what it left: registers, memory, and the flags that it defines.
    python3 each.py > each.c && x86_64-linux-gnu-gcc -O1 -static -o each each.c
Then its output under the translator has to be the real one's, a line an instruction."""
C, P, Z, S, O = 1, 4, 0x40, 0x80, 0x800
ALL, LOGIC = C | P | Z | S | O, C | P | Z | S | O
G = {1: ("al", "cl", "dl"), 2: ("ax", "cx", "dx"), 4: ("eax", "ecx", "edx"), 8: ("rax", "rcx", "rdx")}
PTR = {1: "byte", 2: "word", 4: "dword", 8: "qword", 16: "xmmword"}
tests = []  # (name, code, flags)
def t(name, code=None, flags=0): tests.append((name, code or name, flags))
def m(w): return f"{PTR[w]} ptr [rsi]"
for w in (1, 2, 4, 8):
    a, c, d = G[w]
    for op in "add or adc sbb and sub xor cmp test".split():
        t(f"{op} {a},{c}", None, ALL); t(f"{op} {m(w)},{c}", None, ALL)
        if op != "test": t(f"{op} {a},{m(w)}", None, ALL)
        t(f"{op} {a},{a}", None, ALL)
        for i in (0, 1, -1, 0x7f, 0x1234 if w > 1 else 0x34): t(f"{op} {a},{i}", None, ALL)
        t(f"{op} {m(w)},-5", None, ALL)
    for op in ("inc", "dec", "neg"): t(f"{op} {a}", None, ALL); t(f"{op} {m(w)}", None, ALL)
    t(f"not {a}", None, ALL); t(f"not {m(w)}")
    for op in "add sub and or xor adc sbb".split(): t(f"lock {op} {m(w)},{c}", None, ALL)
    for op in ("inc", "dec", "neg", "not"): t(f"lock {op} {m(w)}", None, ALL if op != "not" else 0)
    t(f"xchg {a},{c}"); t(f"xchg {m(w)},{c}"); t(f"xadd {a},{c}", None, ALL); t(f"lock xadd {m(w)},{c}", None, ALL)
    t(f"cmpxchg {c},{d}", None, ALL); t(f"lock cmpxchg {m(w)},{d}", None, ALL); t(f"cmpxchg {m(w)},{d}", None, ALL)
    t(f"cmpxchg equal {w}", f"mov {m(w)},{a}; lock cmpxchg {m(w)},{d}", ALL)
    for op in ("shl", "shr", "sar", "rol", "ror"):
        for i in (1, 2, w * 8 - 1, w * 8 // 2 + 1): t(f"{op} {a},{i}", None, (C | (O if i == 1 else 0)) if op[0] == "r" else C | P | Z | S | (O if i == 1 else 0))
        f = C if op[0] == "r" else P | Z | S | (C if w > 2 else 0)
        t(f"{op} {a},cl", None, f); t(f"{op} {m(w)},cl", None, f); t(f"{op} cl of 0, {w}", f"mov ecx,0; {op} {a},cl", ALL)
    if w >= 4:
        for op in ("rcr", "rcl"): t(f"{op} {a},1", None, C)
        for op in ("shld", "shrd"):
            for i in (1, 7, w * 8 - 1): t(f"{op} {a},{d},{i}", None, C | P | Z | S)
            t(f"{op} {a},{d},cl", None, P | Z | S | C); t(f"{op} {m(w)},{d},cl", None, P | Z | S | C)
        t(f"bswap {a}")
        t(f"lea {a},[rcx+rdx*4+0x1234]"); t(f"lea {a},[rcx-8]"); t(f"lea {a},[rdx*8+5]"); t(f"lea {a},[rcx+rcx*2]"); t(f"lea {a},[rcx+rdx*1-0x7654321]")
    if w >= 2:
        for op in ("bt", "bts", "btr", "btc"):
            t(f"{op} {a},{c}", None, C); t(f"{op} {a},5", None, C); t(f"{op} {m(w)},7", None, C); t(f"lock {op} {m(w)},7" if op != "bt" else f"bt {m(w)},3", None, C)
            t(f"{op} far {w}", f"movsx {G[8][1]},cl; {op} {PTR[w]} ptr [rsi+32],{c}", C)
        for op in ("bsf", "bsr"): t(f"{op} {a},{c}", None, Z)
        t(f"imul {a},{c}", None, C | O); t(f"imul {a},{m(w)}", None, C | O); t(f"imul {a},{c},{-77}", None, C | O); t(f"imul {a},{c},1000", None, C | O)
        t(f"push {a}; pop {c}") if w in (8,) else None
        for cc in "o no b ae e ne be a s ns p np l ge le g".split(): t(f"cmov{cc} {a},{c}")
        for s in (1, 2):
            if s < w: t(f"movzx {a},{G[s][1]}"); t(f"movsx {a},{G[s][1]}"); t(f"movzx {a},{m(s)}"); t(f"movsx {a},{m(s)}")
    t(f"mul {c}", None, C | O); t(f"imul {c}", None, C | O); t(f"mul {m(w)}", None, C | O)
    t(f"mov {a},{c}"); t(f"mov {m(w)},{c}"); t(f"mov {a},{m(w)}"); t(f"mov {a},-3"); t(f"mov {m(w)},-3")
    # A dividend whose quotient fits
    hi = {1: "movzx eax,al", 2: "xor edx,edx", 4: "xor edx,edx", 8: "xor edx,edx"}[w]
    t(f"div {c}", f"or {c},1; {hi}; div {c}"); t(f"idiv {c}", f"or {c},1; shr {a},1; sar {c},1; or {c},1; {hi}; idiv {c}")
    if w > 1: t(f"idiv neg {w}", f"or {c},5; {({2: 'cwd', 4: 'cdq', 8: 'cqo'})[w]}; idiv {c}")
    if w > 1: t(f"div wide {w}", f"or {c},{1 << 14}; mov {d},{c}; shr {d},1; div {c}")
    for op, r in (("movs", ""), ("stos", ""), ("movs", "rep "), ("stos", "rep ")):
        t(f"{r}{op}{'bwdq'[(1, 2, 4, 8).index(w)]}", f"lea rdi,[rsi+16]; mov ecx,3; {r}{op}{'bwdq'[(1, 2, 4, 8).index(w)]}; sub rdi,rsi; mov rdx,rdi; lea rsi,[rip+mem]")
    t(f"rep movs over itself {w}", f"lea rdi,[rsi+{w}]; mov ecx,5; rep movs{'bwdq'[(1, 2, 4, 8).index(w)]}; lea rsi,[rip+mem]")
    t(f"repne scas {w}", f"mov rdi,rsi; mov ecx,6; repne scas{'bwdq'[(1, 2, 4, 8).index(w)]}; lea rdx,[rdi]; sub rdx,rsi", ALL)
    t(f"repe cmps {w}", f"lea rdi,[rsi+16]; mov ecx,2; repe cmps{'bwdq'[(1, 2, 4, 8).index(w)]}; mov rdx,rdi; lea rsi,[rip+mem]; sub rdx,rsi", ALL)
for code in ("cbw", "cwde", "cdqe", "cwd", "cdq", "cqo", "mov ah,cl", "mov cl,ah", "add ah,ch", "xor al,ah", "movzx ecx,ah", "movsx edx,ch", "test ah,8", "sete ah", "xchg al,ah", "movsxd rax,ecx", "xor eax,eax", "sub rcx,rcx", "mov eax,eax", "mov ax,[rsi]"):
    t(code, None, ALL if code.startswith(("test", "add", "xor", "sub")) else 0)
t("clc", None, C); t("stc", None, C); t("cmc", None, C); t("sahf", None, C | P | Z | S); t("popcnt rax,rcx", None, Z) ; t("popcnt eax,ecx", None, Z); t("popcnt ax,cx", None, Z)
t("lahf by hand", "pushfq; pop rax; and eax,0xcd5"); t("loop", "mov ecx,3; 1: add rax,rdx; loop 1b", ALL); t("jrcxz", "jrcxz 1f; inc rax; 1:", Z)
t("flags back from a call", "call 1f; mov edx,1; ja 3f; mov edx,2; jmp 3f; 1: cmp rax,rcx; ret; 3:"); t("flags back past a jump", "call 1f; mov edx,1; jl 3f; mov edx,2; jmp 3f; 1: cmp rax,rcx; jmp 2f; 2: lea rdi,[rax]; ret; 3:")
t("enter leave", "push rbp; mov rbp,rsp; push rax; leave"); t("call and ret", "call 1f; jmp 2f; 1: add rax,5; ret; 2:")
# Every condition, after each thing that sets the flags in a way of its own
CC = "o no b ae e ne be a s ns p np l ge le g".split()
for w in (1, 2, 4, 8):
    a, c, d = G[w]
    for name, op in (("cmp", f"cmp {a},{c}"), ("cmp0", f"cmp {a},0"), ("add", f"add {a},{c}"), ("sub", f"sub {a},{c}"), ("test", f"test {a},{c}"), ("self", f"test {a},{a}"), ("and", f"and {a},{c}"), ("inc", f"inc {a}"), ("dec", f"dec {a}"), ("neg", f"neg {a}"), ("adc", f"adc {a},{c}"), ("sbb", f"sbb {a},{c}"), ("shl", f"shl {a},1"), ("shr", f"shr {a},1"), ("sar", f"sar {a},1"), ("xadd", f"xadd {a},{c}")):
        for cc in CC: t(f"{name} {w} set{cc}", f"{op}; set{cc} dl"); 
        t(f"{name} {w} branches", "; ".join([op, "mov edx,0"] + [f"j{cc} 1f; or edx,{1 << k}; 1:" for k, cc in enumerate(CC[:4])] + ["lea edx,[rdx]"]) if False else f"{op}; mov edx,0; jl 1f; mov edx,1; 1: ja 1f; lea edx,[rdx+2]; 1: jne 1f; lea edx,[rdx+4]; 1: js 1f; lea edx,[rdx+8]; 1:")
for op, w in (("ucomisd xmm0,xmm1", 8), ("ucomiss xmm0,xmm1", 4), ("comisd xmm0,qword ptr [rsi]", 8), ("comiss xmm1,xmm0", 4)):
    t(op, None, ALL)
    for cc in CC: t(f"{op} set{cc}", f"{op}; set{cc} dl"); t(f"{op} j{cc}", f"{op}; mov edx,1; j{cc} 1f; mov edx,2; 1:")
X = """addps subps mulps divps addpd subpd mulpd divpd andps andpd pand orps orpd por xorps xorpd pxor andnps andnpd pandn minps maxps minpd maxpd
paddb paddw paddd paddq psubb psubw psubd psubq paddsb paddusb psubsb psubusb paddsw paddusw psubsw psubusw pmullw pmaddwd pmulhw pmulhuw pmuludq psadbw
pminub pmaxub pminsw pmaxsw pavgb pavgw pcmpeqb pcmpeqw pcmpeqd pcmpgtb pcmpgtw pcmpgtd packsswb packuswb packssdw punpcklbw punpckhbw punpcklwd punpckhwd
punpckldq punpckhdq punpcklqdq punpckhqdq unpcklps unpckhps unpcklpd unpckhpd sqrtps sqrtpd cvtdq2ps cvttps2dq cvtps2dq cvttpd2dq cvtpd2dq cvtpd2ps psllw pslld psllq psrlw psrld psrlq psraw psrad""".split()
for op in X: t(f"{op} xmm0,xmm1"); t(f"{op} xmm0,{m(16)}")
for op in ("pxor", "pcmpeqb", "pcmpeqd", "xorps", "psubb", "mulpd"): t(f"{op} xmm0,xmm0")
for op in ("psllw", "pslld", "psllq", "psrlw", "psrld", "psrlq", "psraw", "psrad"):
    for i in (0, 1, 7, 15, 16, 31, 33, 63, 64, 200): t(f"{op} xmm0,{i}"); t(f"{op} small {i}", f"mov eax,{i}; movd xmm1,eax; {op} xmm0,xmm1")
for i in (0, 1, 8, 15, 16, 77): t(f"pslldq xmm0,{i}"); t(f"psrldq xmm0,{i}")
for op in ("cvtdq2pd", "cvtps2pd"): t(f"{op} xmm0,xmm1"); t(f"{op} xmm0,qword ptr [rsi]")
for op in ("pshufd", "pshuflw", "pshufhw", "shufps", "shufpd"):
    for i in (0x1b, 0xe4, 0x39, 0xd8, 0x4e): t(f"{op} xmm0,xmm1,{i if op != 'shufpd' else i & 3}")
for op in ("cmpps", "cmppd", "cmpss", "cmpsd"):
    for i in range(8): t(f"{op} xmm0,xmm1,{i}")
for op in "add sub mul div min max sqrt".split():
    for s, w in (("ss", 4), ("sd", 8)): t(f"{op}{s} xmm0,xmm1"); t(f"{op}{s} xmm0,{m(w)}")
for s, w in (("ss", 4), ("sd", 8)):
    for r in ("eax", "rax"): t(f"cvtsi2{s} xmm0,{r}"); t(f"cvt{s}2si {r},xmm0"); t(f"cvtt{s}2si {r},xmm0"); t(f"cvtt{s}2si {r},{m(w)}")
    t(f"mov{s} xmm0,xmm1"); t(f"mov{s} xmm0,{m(w)}"); t(f"mov{s} {m(w)},xmm1")
# MMX: into two of its own and back, for what is printed
def mmx(name, code): t(f"mmx {name}", f"movq mm0,qword ptr in[rip+32]; movq mm1,qword ptr in[rip+48]; {code}; movq rax,mm0; movq rdx,mm1; emms")
for op in """pand por pxor pandn paddb paddw paddd paddq psubb psubw psubd psubq paddsb paddusb psubsb psubusb paddsw paddusw psubsw psubusw pmullw pmaddwd pmulhw pmulhuw pmuludq psadbw
pminub pmaxub pminsw pmaxsw pavgb pavgw pcmpeqb pcmpeqw pcmpeqd pcmpgtb pcmpgtw pcmpgtd packsswb packuswb packssdw punpckhbw punpckhwd punpckhdq""".split(): mmx(op, f"{op} mm0,mm1"); mmx(f"{op} of memory", f"{op} mm0,{m(8)}")
for op in "punpcklbw punpcklwd punpckldq".split(): mmx(op, f"{op} mm0,mm1"); mmx(f"{op} of memory", f"{op} mm0,{m(4)}")
for op in "psllw pslld psllq psrlw psrld psrlq psraw psrad".split():
    mmx(f"{op} by mm1", f"{op} mm0,mm1")
    for i in (0, 1, 7, 15, 16, 31, 33, 63, 64, 200): mmx(f"{op} {i}", f"{op} mm0,{i}"); mmx(f"{op} by {i} in mm1", f"mov eax,{i}; movd mm1,eax; {op} mm0,mm1")
for op in ("pxor", "pcmpeqb", "psubw"): mmx(f"{op} itself", f"{op} mm0,mm0")
for i in (0x1b, 0xe4, 0x39, 0xd8, 0x4e): mmx(f"pshufw {i}", f"pshufw mm0,mm1,{i}"); mmx(f"pshufw {i} of memory", f"pshufw mm0,{m(8)},{i}")
for i in (0, 1, 3): mmx(f"pextrw {i}", f"pextrw ecx,mm1,{i}"); mmx(f"pinsrw {i}", f"pinsrw mm0,ecx,{i}"); mmx(f"pinsrw {i} of memory", f"pinsrw mm0,{m(2)},{i}")
for c in ("pmovmskb ecx,mm0", "movd mm0,ecx", "movd mm0,dword ptr [rsi]", "movd dword ptr [rsi],mm1", "movd ecx,mm1", "movq mm0,rcx", "movq mm0,mm1", "movq mm0,qword ptr [rsi+8]", "movq qword ptr [rsi+8],mm1", "movntq qword ptr [rsi],mm0", "movq2dq xmm0,mm1", "movdq2q mm0,xmm1"): mmx(c, c)
t("cvtsd2ss xmm0,xmm1"); t("cvtss2sd xmm0,xmm1"); t("cvtsi2sd xmm0,qword ptr [rsi]"); t("cvtsi2ss xmm0,dword ptr [rsi]")
for c in ("movd xmm0,eax", "movq xmm0,rax", "movd eax,xmm0", "movq rax,xmm1", "movq xmm0,xmm1", "movd xmm0,dword ptr [rsi]", "movq xmm0,qword ptr [rsi]", "movd dword ptr [rsi],xmm0", "movq qword ptr [rsi],xmm0", "movaps xmm0,xmm1", "movups xmm0,[rsi+3]", "movups [rsi+3],xmm0", "movdqa xmm0,[rsi]", "movntdq [rsi],xmm0", "movhps xmm0,qword ptr [rsi]", "movlps xmm0,qword ptr [rsi]", "movhpd qword ptr [rsi],xmm0", "movlpd qword ptr [rsi],xmm0", "movhlps xmm0,xmm1", "movlhps xmm0,xmm1", "movmskps eax,xmm0", "movmskpd eax,xmm0", "pmovmskb eax,xmm0", "pextrw eax,xmm0,3", "pinsrw xmm0,ecx,5", "pinsrw xmm0,word ptr [rsi],2", "movnti [rsi],rcx"): t(c)
t("cmpxchg16b", "mov rbx,rcx; mov rdi,rdx; movaps xmm1,[rsi]; lock cmpxchg16b [rsi]", Z)
t("cmpxchg16b same", "mov rbx,rax; mov rcx,rdx; mov rax,[rsi]; mov rdx,[rsi+8]; lock cmpxchg16b [rsi]", Z)
for c in ("fld qword ptr [rsi]; fadd qword ptr [rsi+8]; fstp qword ptr [rsi]", "fild qword ptr [rsi]; fistp qword ptr [rsi+8]", "fild dword ptr [rsi]; fild dword ptr [rsi+4]; fdivp st(1),st; fstp qword ptr [rsi]", "fild dword ptr [rsi]; fild dword ptr [rsi+4]; fsubrp st(1),st; fstp qword ptr [rsi]", "fild dword ptr [rsi]; fild dword ptr [rsi+4]; fsubp st(1),st; fstp qword ptr [rsi]", "fild dword ptr [rsi]; fild dword ptr [rsi+4]; fsub st,st(1); fstp qword ptr [rsi]; fstp st(0)", "fild dword ptr [rsi]; fild dword ptr [rsi+4]; fxch; fst qword ptr [rsi]; fsubr st,st(1); fstp dword ptr [rsi+8]; fstp st(0)"): t(c)
t("fcomip", "fild dword ptr [rsi]; fild dword ptr [rsi+4]; fcomip st,st(1); fstp st(0)", C | P | Z)
t("fucomi", "fld qword ptr [rsi]; fld qword ptr [rsi+8]; fucomi st,st(1); fstp st(0); fstp st(0)", C | P | Z)
t("fnstsw", "fld qword ptr [rsi]; fld qword ptr [rsi+8]; fucompp; fnstsw ax; and eax,0x4500")
t("fld80", "fld qword ptr [rsi]; fstp tbyte ptr [rsi+16]; fld tbyte ptr [rsi+16]; fstp qword ptr [rsi+8]; movzx eax,word ptr [rsi+24]; mov rcx,[rsi+16]")

print('''#include <stdint.h>
#include <stdio.h>
#include <string.h>
struct in { uint64_t a, c, d, f; uint64_t x[2], y[2]; uint64_t m[8]; } in, out;
__attribute__((aligned(16))) uint64_t mem[8];
static uint64_t s = 88172645463325252ull;
static uint64_t rnd(void) { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s; }
static uint64_t odd(int k) {
  static const uint64_t e[] = {0, 1, ~0ull, 0x8000000000000000ull, 0x7fffffffffffffffull, 0x80000000, 0x7fffffff, 0xffffffff, 0x8000, 0x7fff, 0xffff, 0x80, 0x7f, 0xff, 0x100000000ull, 2, 0x8080808080808080ull, 31, 32, 63, 64, 0x8000000080000000ull};
  uint64_t r = rnd(); switch (k % 3) { case 0: return r; case 1: return e[r % 22]; } return r >> (rnd() & 63); }
static uint64_t flt(int k, int d) {
  static const double e[] = {0, -0.0, 1, -1, 0.5, 1.5, 2.5, -2.5, 1e10, -1e10, 1e300, 2147483647, 2147483648.0, -2147483648.0, -2147483649.0, 9223372036854775808.0, 4294967296.5, 1e-310};
  uint64_t r = rnd(), u; double v = k % 5 == 4 ? 0 : k % 2 ? e[r % 18] : ((double)(int64_t)r) / (1ull << (rnd() & 62)); if (k % 11 == 7) v = __builtin_inf();
  if (d) { memcpy(&u, &v, 8); return u; } float f[2] = {(float)v, (float)(v * 0.75)}; memcpy(&u, f, 8); return u; }
__attribute__((noinline)) static void fill(int k, int kind) {
  in.a = odd(k); in.c = odd(k / 3); in.d = odd(k + 1); if (k % 7 == 0) in.c = in.a; in.f = rnd() & 0x8c5;
  for (int i = 0; i < 2; i++) { in.x[i] = kind == 0 ? odd(k + i) : flt(k + i, kind == 1); in.y[i] = kind == 0 ? odd(k / 3 + i) : flt(k / 5 + i, kind == 1); if (k % 9 == 0) in.y[i] = in.x[i]; }
  for (int i = 0; i < 8; i++) in.m[i] = kind == 0 ? odd(k / 2 + i) : i < 2 && k % 4 ? flt(k / 2 + i, kind == 1) : in.x[i & 1]; memcpy(mem, in.m, 64); }
static uint64_t h; static void mix(uint64_t v) { h = (h ^ v) * 0x100000001b3ull; h ^= h >> 29; }
/* Which nan it is, nobody says */
static uint64_t same(uint64_t v, int kind) { if (kind == 1 && (v << 1) > 0xffe0000000000000ull) return 1; if (kind == 2) { if (((uint32_t)v << 1) > 0xff000000u) v = v >> 32 << 32 | 1; if (((uint32_t)(v >> 32) << 1) > 0xff000000u) v = (uint32_t)v | 1ull << 32; } return v; }
#define DO(code) __asm__ volatile(".intel_syntax noprefix\\n push rbx\\n push qword ptr in[rip+24]\\n lea rsi,mem[rip]\\n mov rax,in[rip]\\n mov rcx,in[rip+8]\\n mov rdx,in[rip+16]\\n movups xmm0,in[rip+32]\\n movups xmm1,in[rip+48]\\n popfq\\n" code "\\n pushfq\\n pop qword ptr out[rip+24]\\n mov out[rip],rax\\n mov out[rip+8],rcx\\n mov out[rip+16],rdx\\n movups out[rip+32],xmm0\\n movups out[rip+48],xmm1\\n pop rbx\\n.att_syntax\\n" ::: "rax", "rcx", "rdx", "rsi", "rdi", "xmm0", "xmm1", "memory", "cc")
static void done(int flags, int kind, int k, int show) {
  mix(out.a); mix(out.c); mix(out.d); mix(out.f & flags); for (int i = 0; i < 2; i++) { mix(same(out.x[i], kind)); mix(same(out.y[i], kind)); } for (int i = 0; i < 8; i++) mix(same(mem[i], kind));
  if (show) { printf("  %3d in a=%016llx c=%016llx d=%016llx f=%03x x=%016llx.%016llx y=%016llx.%016llx m=%016llx.%016llx\\n", k, (long long)in.a, (long long)in.c, (long long)in.d, (int)in.f, (long long)in.x[1], (long long)in.x[0], (long long)in.y[1], (long long)in.y[0], (long long)in.m[0], (long long)in.m[1]);
    printf("     out a=%016llx c=%016llx d=%016llx f=%03x x=%016llx.%016llx y=%016llx.%016llx m=%016llx.%016llx\\n", (long long)out.a, (long long)out.c, (long long)out.d, (int)(out.f & flags), (long long)same(out.x[1], kind), (long long)same(out.x[0], kind), (long long)out.y[1], (long long)out.y[0], (long long)same(mem[0], kind), (long long)same(mem[1], kind)); } }
#include <stdlib.h>
#define T(n, name, code, flags, kind) if (only < 0 || only == n) { s = 88172645463325252ull + n; h = 0; for (int k = 0; k < 160; k++) { fill(k, kind); DO(code); done(flags, kind, k, only == n); } printf("%d %s: %016llx\\n", n, name, (unsigned long long)h); }
''')
rows = []
for n, (name, code, flags) in enumerate(tests):
    op = code.split()[0]
    first = name.split()[0]
    kind = 0
    if "xmm" in code or "fld" in code:
        if first.endswith(("ss", "ps", "ps2dq", "ss2si", "ps2pd", "ss2sd")) and not first.startswith(("cvtdq", "cvtsi")): kind = 2
        elif first.endswith(("sd", "pd", "pd2dq", "sd2si", "pd2ps", "sd2ss")) and not first.startswith(("cvtdq", "cvtsi")) or first in ("fld", "fucomi", "fnstsw", "fld80"): kind = 1
        if first.startswith(("cvtdq2ps", "cvtsi2ss", "cvtsd2ss", "cvtpd2ps")) : kind = {"cvtsd2ss": 1, "cvtpd2ps": 1}.get(first, 0)
    if first in ("fucomi", "fnstsw", "fld80"): kind = 1
    esc = "; ".join(x.strip() for x in code.split(";")).replace("rip+mem", "mem[rip]").replace("[mem[rip]]", "mem[rip]").replace("; ", "\\n ")
    rows.append(f'T({n}, "{name}", "{esc}", {flags}, {kind})')
size = 60
for k in range(0, len(rows), size): print(f"static void part{k // size}(int only) {{\n" + "\n".join(rows[k:k + size]) + "\n}")
print("int main(int c, char **v) { setvbuf(stdout, 0, _IOLBF, 0); int only = c > 1 ? atoi(v[1]) : -1;\n" + "\n".join(f"part{k // size}(only);" for k in range(0, len(rows), size)) + "\n}")
