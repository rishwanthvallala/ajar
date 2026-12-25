/* What clang 18 turns setjmp and longjmp into calls of, with -wasm-enable-sjlj:
 * a jump is an exception, and each function that called setjmp has a table of
 * the calls it made, to know its own by. The C library has what newer clangs
 * call. */
#include <stdint.h>
#include <stdlib.h>

struct call { uintptr_t id; uint32_t label; };

static _Thread_local uint32_t second;    /* the second value a function returns */
uint32_t getTempRet0(void) { return second; }
void setTempRet0(uint32_t value) { second = value; }

/* The table ends with an id of 0, and is one longer than `size`. */
struct call *saveSetjmp(uintptr_t *env, uint32_t label, struct call *table, uint32_t size) {
	static _Atomic uintptr_t last;
	uint32_t i = 0;
	while (i < size && table[i].id) i++;
	if (i == size) {
		size *= 2;
		table = realloc(table, (size + 1) * sizeof *table);
		if (!table) abort();
	}
	*env = ++last;
	table[i] = (struct call){ *env, label };
	table[i + 1].id = 0;
	second = size;
	return table;
}

uint32_t testSetjmp(uintptr_t id, struct call *table, uint32_t size) {
	for (uint32_t i = 0; i < size && table[i].id; i++) {
		if (table[i].id == id) return table[i].label;
	}
	return 0;
}

static _Thread_local struct { void *env; int value; } jump;
void __wasm_longjmp(void *env, int value) {
	jump.env = env;
	jump.value = value ? value : 1;
	__builtin_wasm_throw(1, &jump);
}
