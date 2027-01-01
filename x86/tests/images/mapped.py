import mmap, os, subprocess, signal
open('/tmp/m','wb').write(b'.'*10000); f=open('/tmp/m','r+b'); m=mmap.mmap(f.fileno(),10000); m[5000:5005]=b'hello'; m.flush(); print(open('/tmp/m','rb').read()[4998:5007]); m[9990:]=b'0123456789'; m.close(); print(open('/tmp/m','rb').read()[-12:])
import ctypes
print(subprocess.run(['python3','-c','import ctypes,mmap; m=mmap.mmap(-1,4096,prot=7); m[:1]=b"\\xf4"; ctypes.CFUNCTYPE(None)(ctypes.addressof(ctypes.c_char.from_buffer(m)))()']).returncode)
