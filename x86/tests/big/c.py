#!/usr/bin/env python3
"""Writes the C program that gcc is timed on: 700 functions, some 330 KB."""
print('#include <stdio.h>\n#include <string.h>\n#include <stdlib.h>')
for i in range(700):
    print(f'''struct s{i} {{ int a[{i%9+2}]; double d; struct s{i} *n; }};
static int f{i}(struct s{i} *p, int k, const char *c) {{ int r = k; for (int i = 0; i < {i%9+2}; i++) {{ if (p->a[i] > k) r += p->a[i] * {i+3}; else switch (c[i % 4]) {{ case 'a': r ^= i; break; case 'b': r -= k / (i + 1); break; default: r = r * 31 + (int)p->d; }} }} while (p->n && r % 7) {{ p = p->n; r += strlen(c) + p->a[1]; }} return r; }}''')
print('int main(void){int r=1;const char*c="abcd";')
for i in range(700): print(f'{{struct s{i} x; memset(&x,0,sizeof x); x.a[1]=r%1000; x.d={i}.5; r=f{i}(&x,r%977,c);}}')
print('printf("%d\\n",r);return 0;}')
