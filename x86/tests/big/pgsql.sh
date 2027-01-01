P=/usr/lib/postgresql/17/bin; D=/tmp/pg
rm -rf $D; $P/initdb -D $D -U postgres -A trust --no-sync --no-instructions -E UTF8 --locale=C >/dev/null 2>&1 || exit 1
