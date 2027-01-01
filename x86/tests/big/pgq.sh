/usr/lib/postgresql/17/bin/postgres --single -D /tmp/pg -c fsync=off ${PGO} postgres > /tmp/q.out 2>/tmp/q.err <<'Q'
drop table if exists t;
create table t as select i id, i*7919::bigint%100003 a, 'row '||(i*31%9973) b from generate_series(1,1000000) i;
create index ta on t(a);
select count(*), sum(a) from t where a between 1000 and 50000;
select b, count(*) c, sum(a) from t group by b order by c desc, b limit 3;
select count(*) from t x join t y on x.a=y.id;
Q
grep -c '" *(typeid' /tmp/q.out; grep ERROR /tmp/q.err
grep -A3 "count = " /tmp/q.out | grep -o "\"[^\"]*\"" | paste -sd" " -
