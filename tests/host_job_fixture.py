"""Private socket fixture: actual job admission, disk, worker, and download; no media tools or publisher."""
import importlib.util
import os
from pathlib import Path
import socket
import sys

root = Path(sys.argv[1])
os.umask(0o077)
spec = importlib.util.spec_from_file_location('fixture_adapter',Path(__file__).resolve().parents[1]/'tools/video-result/adapter.py')
ad = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ad)
config = dict(state=str(root),exports=str(root),allowDirectRender=True,allowPublicSubmission=False,
              until=4102444800000,mid='123',publicationSha='b'*64)
ad.load_config = lambda: config
ad.inspect = lambda *args: {'status':'LOCAL_MEDIA_ONLY'}


def produce(config, args, invoke):
    data = args['content'].encode()*8192
    path = root/args['operation']/'video.mp4'
    with path.open('xb') as f:
        f.write(data)
    return dict(operation=args['operation'],sourceSha=args['sourceSha'],rightsCleared=True,aiDeclared=True,
                metadataSha='c'*64,sourcesSha='d'*64,reviewed=True,files={'video.mp4':ad.digest(data)})


ad.produce = produce
with socket.socket(socket.AF_UNIX) as listener:
    listener.bind(str(root/'worker.sock'))
    listener.listen()
    print('ready',flush=True)
    while True:
        client,_ = listener.accept()
        with client:
            client.settimeout(5)
            ad.Handler(client,('local',0),None)
