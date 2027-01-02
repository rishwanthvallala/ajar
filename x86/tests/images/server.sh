cd /tmp; export PATH=$PATH:/usr/lib/postgresql/17/bin
initdb -D /tmp/d -A trust > /dev/null && pg_ctl -D /tmp/d -l /tmp/log -w start | tail -1
psql -Atc "create table t (a int primary key, b text)" -c "insert into t select g, md5(g::text) from generate_series(1, 2000) g" postgres
for k in 1 2; do psql -Atc "update t set b = b || '$k' where a <= 100" postgres & done; wait %1 %2 2> /dev/null
psql -Atc "select count(*), sum(length(b)) from t" postgres
pgbench -i -q postgres 2> /dev/null; pgbench -c 4 -j 2 -t 50 postgres 2> /dev/null | grep processed
# What each of them took in adds up, and nothing was lost between them
psql -Atc "select (select sum(abalance) from pgbench_accounts) = sum(delta), (select sum(bbalance) from pgbench_branches) = sum(delta), count(*) from pgbench_history" postgres
pg_ctl -D /tmp/d -m fast stop | tail -1
