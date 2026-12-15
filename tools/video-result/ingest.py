"""Import a previously approved, root-provisioned issue. Does not grant rights or submit."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parent))
from adapter import digest, load_config, require, sha
from editorial import RANK, text, trusted, verify_record


def publish_file(target, expected, source):
    # A reader can never observe a partial approval. Repeats require the same bytes.
    directory = target.parent
    require(directory.is_absolute() and directory.resolve(strict=True)==directory)
    require(all(p.stat().st_uid==0 and not p.stat().st_mode & 0o022 for p in [directory,*directory.parents]))
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
        name = Path(tmp.name)
    try:
        checksum = hashlib.sha256()
        with name.open('wb') as out:
            while chunk := source.read(1024*1024):
                checksum.update(chunk)
                out.write(chunk)
            require(checksum.hexdigest()==expected)
            out.flush()
            os.fchown(out.fileno(),0,directory.stat().st_gid)
            os.fchmod(out.fileno(),0o640)
            os.fsync(out.fileno())
        try:
            os.link(name,target)
        except FileExistsError:
            with trusted(target).open('rb') as existing:
                require(hashlib.file_digest(existing,'sha256').hexdigest()==expected)
        fd=os.open(directory,os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        name.unlink()


def ingest(config, bundle, expected):
    import io
    require(os.geteuid()==0 and sha(expected))
    raw=trusted(bundle/'approval.json').read_bytes()
    require(digest(raw)==expected)
    record=json.loads(raw)
    operation=record.get('operation')
    require(sha(record['sourceSha']))
    brief=trusted(bundle/'brief.txt').read_bytes()
    verify_record(config,dict(operation=operation,sourceSha=digest(brief)),record)
    rows=json.loads(brief)['items']
    require(0<len(rows)<=60 and len(rows)==len(record['items']))
    editorial=config['editorial']
    files={}
    for row, item in zip(rows,record['items']):
        require(row['url']==item['url'] and isinstance(item['assets'],list))
        if not item['assets']:
            text(item['fallbackReason'],160)
        for choice in item['assets']:
            key,ext,kind=choice['sha'],choice['ext'],choice['type']
            require(sha(key) and kind in RANK and ext in (('mp4',) if kind.endswith('video') else ('png','jpg')))
            text(choice['license'],300)
            text(choice['credit'],29)
            files[key+'.'+ext]=key
    for name,key in files.items():
        with trusted(bundle/name).open('rb') as stream:
            publish_file(Path(editorial['assets'])/name,key,stream)
    verify_record(config,dict(operation=operation,sourceSha=digest(brief)),record)
    key='issue-'+record['sourceSha'] if editorial.get('preapprovedIssues') is True else operation
    publish_file(Path(editorial['approvals'])/(key+'.json'),expected,io.BytesIO(raw))
    return len(files)


if __name__=='__main__':
    os.umask(0o077)
    require(len(sys.argv)==4)
    print(json.dumps({'importedAssets':ingest(load_config(),Path(sys.argv[2]),sys.argv[3])}))
