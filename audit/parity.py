import runpy,sys,types,hashlib,json,io
from PIL import Image
sys.modules['omegaconf']=types.SimpleNamespace(OmegaConf=None)
Config=runpy.run_path('base/manga-image-translator/manga_translator/config.py')['Config']
jobs=runpy.run_path('base/manga-image-translator/server/jobs.py')
s=open('config.json','rb').read()
for obj in (json.loads(s),dict(detector=dict(detector='ctd'),ocr=dict(ocr='mocr'),translator=dict(translator='sugoi',target_lang='ENG'),inpainter=dict(inpainter='none'),upscale=dict(upscale_ratio=None,revert_upscaling=False),colorizer=dict(colorizer='none'))):
 out=jobs['canonical_config_json'](Config.model_validate(obj)).encode()
 print(len(out),out==s,hashlib.sha256(out).hexdigest())
 if out!=s:print([(k,v) for k,v in json.loads(out).items() if v!=json.loads(s).get(k)])
print(jobs['validate_idempotency_key'](hashlib.sha256(b'1234\0'+s+b'\0fp-1\0image').hexdigest()))
