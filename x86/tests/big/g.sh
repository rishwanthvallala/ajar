set -e
rm -rf /root/g; mkdir -p /root/g; cd /root/g; cp -r /usr/lib/python3.13 src; 
export GIT_AUTHOR_DATE='2027-01-01T00:00:00Z' GIT_COMMITTER_DATE='2027-01-01T00:00:00Z' GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=t GIT_CONFIG_KEY_1=user.email GIT_CONFIG_VALUE_1=t@t
git init -q -b main .; git add -A; git commit -qm one; echo x >> src/ast.py; git diff --stat; git commit -qam two; git log --format=%T; git fsck 2>&1 | tail -1
