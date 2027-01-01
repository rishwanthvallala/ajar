package main
import ("fmt"; "sort"; "strings"; "sync"; "time"; "errors"; "os"; "runtime")
type T struct { a int; s string }
func f(n int) (r int, err error) { defer func() { if x := recover(); x != nil { err = fmt.Errorf("caught: %v", x) } }(); a := []int{1, 2, 3}; return a[n], nil }
func deep(n int) int { var b [64]int; if n == 0 { return 0 }; b[n%64] = n; return deep(n-1) + b[n%64] }
func main() {
	m := map[string]int{}; for _, w := range strings.Fields("the cat and the dog and the bird") { m[w]++ }
	k := []string{}; for w := range m { k = append(k, w) }; sort.Strings(k); for _, w := range k { fmt.Print(w, "=", m[w], " ") }; fmt.Println()
	_, e := f(7); fmt.Println(e)
	var w sync.WaitGroup; var mu sync.Mutex; t := 0
	for g := 0; g < 50; g++ { w.Add(1); go func() { defer w.Done(); s := 0; for i := 0; i < 200000; i++ { s += i % (g + 1) }; mu.Lock(); t += s; mu.Unlock() }() }; w.Wait(); fmt.Println("sum", t)
	c := make(chan T); go func() { for i := 0; i < 3; i++ { c <- T{i, strings.Repeat("x", i)}; time.Sleep(time.Millisecond) }; close(c) }(); for x := range c { fmt.Printf("%+v ", x) }; fmt.Println()
	fmt.Println(deep(100000)); d := make(chan bool); go func() { for { select { case <-d: return; default: } } }(); runtime.GC(); d <- true
	_, e = os.Open("/none"); fmt.Println(errors.Is(e, os.ErrNotExist), 1.0/3, 1e100)
	var p *T; defer func() { fmt.Println("nil:", recover()) }(); fmt.Println(p.a)
}
