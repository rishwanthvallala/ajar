public class Nil {
    int n; Nil next;
    static int of(Nil x) { return x.n; }
    public static void main(String[] a) {
        int caught = 0; Nil one = new Nil(); one.n = 2;
        // Often enough that it is compiled, where nothing asks first
        for (int k = 0; k < 200000; k++) try { caught += of(k % 1000 == 0 ? null : one) - 2; } catch (NullPointerException e) { caught++; }
        System.out.println("caught " + caught);
        try { System.out.println(one.next.n); } catch (NullPointerException e) { System.out.println(e.getMessage()); }
    }
}
