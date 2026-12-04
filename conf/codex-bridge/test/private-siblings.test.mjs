import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,symlinkSync,chmodSync,statSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {preparePrivateSiblings} from '../isolated-engine-profile.mjs'

test('sibling mount setup is replayable and rejects unsafe existing children', () => {
  const root=mkdtempSync(join(tmpdir(),'mount-siblings-'))
  try {
    for(let i=0;i<2;i++) preparePrivateSiblings(root,['neutral','skill-view'])
    assert.equal(statSync(join(root,'neutral')).mode & 0o777,0o700)
    symlinkSync(join(root,'neutral'),join(root,'alias'))
    for(const name of ['alias','../outside','.','..']) assert.throws(()=>preparePrivateSiblings(root,[name]),{code:'TYPED_INSPECTION_PROFILE_DIRECTORY_UNSAFE'})
    chmodSync(join(root,'neutral'),0o755)
    assert.throws(()=>preparePrivateSiblings(root,['neutral']),{code:'TYPED_INSPECTION_PROFILE_DIRECTORY_UNSAFE'})
  } finally {rmSync(root,{recursive:true,force:true})}
})
