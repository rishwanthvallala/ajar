mkdir -p /tmp/ag; cd /tmp/ag
for w in one two three; do
  printf '#include <stdio.h>\n#include <stdlib.h>\nstatic int c(const void*a,const void*b){return *(int*)a-*(int*)b;}\nint main(){int v[4]={4,2,3,1};qsort(v,4,4,c);printf("%%s %%d %%.2f\\n","%s",v[0],atof("1.5"));puts("%s");return 0;}\n' $w $w > p.c
  gcc -O1 -static -o p p.c; ./p; ./p; sleep 2; ./p
done
