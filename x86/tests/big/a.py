import json, re, hashlib, time, collections
def nbody(n):
    b=[[0,0,0,0,0,0,39.47],[4.84,-1.16,-.10,.6,2.8,-.02,.037],[8.34,4.12,-.4,-1.01,1.8,.008,.011],[12.89,-15.11,-.22,1.08,.86,-.01,.0017]]
    for _ in range(n):
        for i in range(4):
            p=b[i]
            for j in range(i+1,4):
                q=b[j]; dx=p[0]-q[0]; dy=p[1]-q[1]; dz=p[2]-q[2]
                m=.001*(dx*dx+dy*dy+dz*dz)**-1.5
                p[3]-=dx*q[6]*m; p[4]-=dy*q[6]*m; p[5]-=dz*q[6]*m
                q[3]+=dx*p[6]*m; q[4]+=dy*p[6]*m; q[5]+=dz*p[6]*m
        for p in b: p[0]+=.001*p[3]; p[1]+=.001*p[4]; p[2]+=.001*p[5]
    return sum(map(sum,b))
print('%.9f'%nbody(60000))
rows=[{'id':i,'name':'user%d'%(i*7919%10007),'tags':[str(i%k) for k in (3,5,7)]} for i in range(60000)]
s=json.dumps(rows); r=json.loads(s)
c=collections.Counter(re.findall(r'user(\d)\d*',s)); print(sorted(c.items()))
print(hashlib.sha256(s.encode()).hexdigest(), len(sorted(r,key=lambda x:x['name'])))
