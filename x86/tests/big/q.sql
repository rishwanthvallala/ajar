create table t(id integer primary key, a int, b text);
with recursive n(i) as (select 1 union all select i+1 from n where i<400000) insert into t select i, i*7919%100003, 'row '||(i*31%9973) from n;
create index ta on t(a); create index tb on t(b);
select count(*), sum(a) from t where a between 1000 and 50000;
select b, count(*) c, sum(a) from t group by b order by c desc, b limit 3;
select count(*) from t x join t y on x.a=y.id;
