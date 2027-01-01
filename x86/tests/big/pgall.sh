[ -d /tmp/pg ] || sh /root/pgsql.sh
S=$(date +%s%N); sh /root/pgq.sh; echo "queries $(( ($(date +%s%N)-S)/1000000 )) ms"
