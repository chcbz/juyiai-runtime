import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]

def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

ad = load(ROOT/'tools/video-result/adapter.py')


class Adapter(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name).resolve()
        self.op = '1'*64
        self.base = dict(operation=self.op, mid='123', sourceSha=ad.digest(b'brief'),
                         publicationSha='a'*64, deadline=ad.now()+180000)
        self.config = dict(allowPublicSubmission=True, mid='123', publicationSha='a'*64, until=self.base['deadline'],
                           state=str(self.root), exports=str(self.root))
        self.proof = dict(operation=self.op, sourceSha=self.base['sourceSha'], reviewed=True,
                          rightsCleared=True, aiDeclared=True, files={}, metadataSha='b'*64, sourcesSha='c'*64)
        self.calls = []
        self.inspect = lambda *args: {'status':'LOCAL_MEDIA_ONLY'}
        self.aid = '12'
        self.lost = False

    def driver(self, config, name, payload):
        self.calls.append(payload['verb'])
        if self.lost and payload['verb']=='submit':
            raise TimeoutError()
        return dict(payload, bound=True, playable=True, aid=self.aid, title='片名',
                    bvid='BV1234567890', status='PUBLIC', secret='not persisted')

    def run_step(self, verb, **changes):
        data = dict(self.base, **changes)
        if verb=='render':
            data['content']='brief'
        return ad.handle(self.config,verb,data,self.inspect,self.driver)

    def render(self):
        with patch.object(ad,'produce',return_value=self.proof):
            self.base['materialSha']=self.run_step('render')['materialSha']

    def test_no_publication_by_default(self):
        self.render()
        del self.config['allowPublicSubmission']
        for setting in [None, False, 'true', 1]:
            if setting is not None:
                self.config['allowPublicSubmission']=setting
            with self.assertRaises(ValueError): self.run_step('submit')
        self.assertFalse(self.calls)
        self.assertFalse((self.root/self.op/'submit.json').exists())

    def test_lost_response_only_lookup(self):
        self.render()
        self.assertEqual('UNKNOWN',self.run_step('lookup')['status'])
        ad.store(self.root/self.op/'click.json', self.base)
        self.lost=True
        with self.assertRaises(TimeoutError): self.run_step('submit')
        with self.assertRaises(FileExistsError): self.run_step('submit')
        self.assertEqual('PUBLIC',self.run_step('lookup')['status'])
        self.assertEqual(['submit','lookup'],self.calls)

    def test_failed_before_click(self):
        self.render()
        self.lost=True
        with self.assertRaises(TimeoutError): self.run_step('submit')
        with self.assertRaises(FileExistsError): self.run_step('submit')
        self.assertEqual('REJECTED',self.run_step('lookup')['status'])
        self.assertEqual(['submit'],self.calls)

    def test_mismatch(self):
        self.render()
        for change in [dict(mid='456'),dict(materialSha='e'*64),dict(deadline=1),dict(publicationSha='d'*64)]:
            with self.assertRaises(ValueError): self.run_step('submit',**change)
        self.assertFalse(self.calls)
        self.assertEqual('CHECK',self.run_step('submit')['status'])
        self.assertNotIn('secret',(self.root/self.op/'receipt.json').read_text())
        self.aid='13'
        with self.assertRaises(ValueError): self.run_step('lookup')

    def test_rights(self):
        self.proof['rightsCleared']=False
        with self.assertRaises(ValueError): self.render()
        self.assertFalse(self.calls)

    @unittest.skipUnless(os.getenv('VIDEO_FIXTURE'), 'requires isolated renderer')
    def test_render(self):
        checker=load(ROOT/'conf/skills/bilibili-publish/scripts/preflight.py')
        fixture=Path(os.environ['VIDEO_FIXTURE'])
        self.config.update(json.loads((fixture/'config.json').read_text()))
        plan=json.loads((fixture/'plan.json').read_text())
        def provider(config, name, payload):
            if name=='prepare': return {**plan, **self.proof}
            if name=='review': return dict(reviewed=True, proofSha=ad.digest(ad.encode(payload['proof'])))
            return self.driver_orig(config,name,payload)
        self.driver_orig=self.driver
        self.driver=provider
        self.inspect=checker.inspect
        self.base['materialSha']=self.run_step('render')['materialSha']
        folder=Path(self.config['exports'])/self.op
        print((folder/'media.json').read_text())
        (folder/'subtitles.srt').write_text('changed')
        with self.assertRaisesRegex(ValueError,'version changed'): self.run_step('submit')
        self.assertFalse(self.calls)

    def test_editorial_exchange(self):
        from importlib.machinery import SourceFileLoader
        from types import ModuleType
        import sys
        mod=ModuleType('preparation')
        mod.__file__=str(ROOT/'tools/video-result/preparation')
        with patch.dict(sys.modules,adapter=ad),patch.object(sys,'path',sys.path.copy()):
            SourceFileLoader('preparation',mod.__file__).exec_module(mod)
        folder=self.root/self.op
        def emit(name,obj):
            path=folder/name
            path.write_bytes(ad.encode(obj));path.chmod(0o600)
            return ad.digest(path.read_bytes())
        def provider(_):
            meta=emit('metadata.json',{'title':'标题'})
            sources=emit('sources.json',{'source':'fixture'})
            emit('plan.json',dict(self.proof,metadataSha=meta,sourcesSha=sources))
        config={'inputs':str(self.root)}
        with patch.object(mod.time,'sleep',provider):
            result=mod.exchange(config,dict(self.base,verb='render',content='brief'))
        self.assertEqual(result['operation'],self.op)
        emit('review.json',dict(self.proof,proofSha='0'*64))
        with self.assertRaises(ValueError):
            mod.exchange(config,dict(self.base,verb='review',proof=self.proof))

    def test_owner_jobs_resume_after_lost_ack_and_never_repeat_publish(self):
        import threading
        def request(step, **extra):
            return dict(providerRequestId=ad.digest((step+':'+self.op).encode()),operation=step,
                        destinationSha256=self.base['publicationSha'],input=dict(self.base,**extra))
        def call(verb,data):
            return ad.owner_job(self.config,verb,data,self.inspect,self.driver)
        def finish(data):
            ad._owner_active[data['providerRequestId']].result(timeout=5)
            for path in self.root.rglob('*'):
                if path.is_file(): path.chmod(0o600)
        prepare=request('owner.render',content='brief')
        lookup=request('owner.render')
        with self.assertRaises(ValueError): call('submit',prepare)
        self.config.update(allowOwnerJobs=True,allowDirectRender=True)
        with self.assertRaises(ValueError): call('submit',prepare)
        self.config['allowDirectRender']=False
        gate=threading.Event()
        def produce(*args):
            gate.wait(3)
            return self.proof
        with patch.object(ad,'load_config',return_value=self.config),patch.object(ad,'produce',side_effect=produce) as producer:
            try:
                self.assertEqual('PENDING',call('submit',prepare)['status'])
                self.assertEqual('PENDING',call('lookup',lookup)['status'])
            finally: gate.set()
            finish(prepare)
            made=call('lookup',lookup)
            self.assertEqual('READY',made['result']['status'])
            self.assertEqual(made,call('submit',prepare))
            producer.assert_called_once()
            with self.assertRaises(ValueError):call('submit',request('owner.publish',materialSha='e'*64))
            publish=request('owner.publish',materialSha=made['result']['materialSha'])
            ad.store(self.root/self.op/'click.json',publish['input'])
            self.lost=True
            self.assertEqual('PENDING',call('submit',publish)['status'])
            finish(publish)
            self.assertEqual(['submit'],self.calls)
            self.assertEqual('PENDING',call('submit',publish)['status'])
            finish(publish)
            self.assertEqual('PUBLIC',call('lookup',publish)['result']['status'])
            self.assertEqual(['submit','lookup'],self.calls)
            with self.assertRaises(ValueError):call('lookup',request('owner.publish',materialSha='a'*64))

    def test_owner_interruption_never_restarts_render_or_grants_submission(self):
        self.config.update(allowOwnerJobs=True,allowPublicSubmission=False)
        key=ad.digest(('owner.render:'+self.op).encode())
        intent=self.root/(key+'.intent')
        ad.store(intent,{'config':ad.digest(ad.encode(self.config)), 'input':self.base})
        intent.chmod(0o600)
        job=dict(operation='owner.render',input=self.base,destinationSha256=self.base['publicationSha'],providerRequestId=key)
        with patch.object(ad,'produce') as producer:
            self.assertEqual('FAILED',ad.owner_job(self.config,'lookup',job,self.inspect)['status'])
            self.assertEqual('FAILED',ad.owner_job(self.config,'submit',dict(job,input=dict(self.base,content='brief')),self.inspect)['status'])
            producer.assert_not_called()
        job.update(operation='owner.publish',providerRequestId=ad.digest(('owner.publish:'+self.op).encode()),input=dict(self.base,materialSha='e'*64))
        with self.assertRaises(ValueError):ad.owner_job(self.config,'submit',job,self.inspect)
        self.assertFalse((self.root/(job['providerRequestId']+'.intent')).exists())

    def test_direct_jobs_never_publish_or_replay_interrupted_render(self):
        job = dict(operation='media.render',providerRequestId=self.op,destinationSha256=self.config['publicationSha'])
        with self.assertRaises(ValueError): ad.render_job(self.config,'submit',dict(job,text='brief'),self.inspect)
        self.config['allowDirectRender'] = True
        with self.assertRaises(ValueError): ad.render_job(self.config,'submit',dict(job,text='brief'),self.inspect)
        self.config['allowPublicSubmission'] = False
        intent = self.root/('render-'+self.op+'.json')
        ad.store(intent,dict(binding=ad.digest(ad.encode(self.config)),source=self.base['sourceSha']))
        intent.chmod(0o600)
        with patch.object(ad,'produce') as producer:
            self.assertEqual(ad.render_job(self.config,'lookup',job,self.inspect)['status'],'FAILED')
            self.assertEqual(ad.render_job(self.config,'submit',dict(job,text='brief'),self.inspect)['status'],'FAILED')
            producer.assert_not_called()
        with self.assertRaises(ValueError): ad.render_job(self.config,'output',job,self.inspect)
        with self.assertRaises(ValueError): ad.render_job(self.config,'submit',dict(job,text='brief',operation='publish'),self.inspect)

    def test_busy_host_refuses_durably_without_starting_an_untracked_worker(self):
        self.config.update(allowDirectRender=True,allowPublicSubmission=False)
        job = dict(operation='media.render',providerRequestId=self.op,destinationSha256=self.config['publicationSha'])
        with (self.root/'lock').open('ab') as busy:
            ad.fcntl.flock(busy,ad.fcntl.LOCK_EX)
            self.assertEqual(ad.render_job(self.config,'submit',dict(job,text='brief'),self.inspect)['status'],'FAILED')
        for path in self.root.glob('render-*.json'): path.chmod(0o600)
        for path in self.root.glob('render-*.result'): path.chmod(0o600)
        self.assertEqual(ad.render_job(self.config,'lookup',job,self.inspect)['status'],'FAILED')
        self.assertEqual(ad.render_job(self.config,'submit',dict(job,text='brief'),self.inspect)['status'],'FAILED')
        self.assertFalse((self.root/self.op).exists())
