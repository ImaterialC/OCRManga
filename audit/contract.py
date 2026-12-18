from parity import *
import asyncio,pathlib,subprocess
def node(source):
 return subprocess.check_output(['node','--input-type=module','-e',source],text=True).strip()
image=Image.new('RGB',(16,16),'white')
raw=io.BytesIO(); image.save(raw,format='PNG')
pathlib.Path('input.png').write_bytes(raw.getvalue())
key=node("""import {readFileSync} from 'node:fs';import {computeIdempotencyKey} from './hash.mjs';console.log(await computeIdempotencyKey(readFileSync('input.png'),JSON.parse(readFileSync('config.json')), 'm1-fixture'))""")
assert jobs['validate_idempotency_key'](key)==hashlib.sha256(raw.getvalue()+b'\0'+s+b'\0m1-fixture\0image').hexdigest()
async def check():
 budget=jobs['ResourceBudgetManager']()
 store=jobs['BackendJobStore'](budget)
 fp=jobs['compute_request_fingerprint'](image,s.decode(),'image','m1-fixture')
 modes=[]
 for i in range(3):
  reservation=await budget.reserve(768)
  job,mode,sub,q=await store.submit_or_attach(idempotency_key=key,request_fingerprint=fp,endpoint_kind='image',media_type='image/png',reservation=reservation)
  modes.append(mode)
  if i==0:
   jid=job.job_id;await store.mark_running(jid);await store.detach_subscriber(jid,sub)
  else:
   assert job.job_id==jid;await budget.release(reservation)
  if i==1:
   assert (await store.get_job_by_key(key)).job_id==jid
   await store.complete_job(jid,raw.getvalue())
   chunks=[]
   while not q.empty():chunks.append(q.get_nowait())
   pathlib.Path('frames.bin').write_bytes(b''.join(chunks))
 assert modes==['created','attached','retained'] and budget.active_slots==0
 print('M1 job store', modes, 'same ID, slots',budget.active_slots)
asyncio.run(check())
print(node("""import {readFileSync} from 'node:fs';import {StreamFrameParser} from './protocol.mjs';const p=new StreamFrameParser();const statuses=[]; for(const byte of readFileSync('frames.bin')) p.push(Uint8Array.of(byte), f=>statuses.push(f.status));const t=p.finish();if(t.status!==0||!readFileSync('input.png').equals(t.payload))throw Error();console.log('M2 parser status',statuses,'exact PNG',t.payload.length)"""))
Image.open('input.png').load()
