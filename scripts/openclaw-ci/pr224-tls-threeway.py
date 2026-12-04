#!/usr/bin/env python3
import argparse, datetime, hashlib, io, json, os, pathlib, platform, shutil, subprocess, time, zipfile
import xml.etree.ElementTree as ET

SOURCE = 'b6d0fafcd1b6f59d275625cb7ab4ed00b81acf5b'
WEBKIT = '3357f9d63e6dd87a53f2aade723482130a55c0cd'
TEST = 'test/js/node/tls/node-tls-duplex-end-verify.test.ts'
ARMS = {
    'fork': dict(sha='9debcc4b9db331d8ea8be404754baf1ffd0c7175', asset=753367525,
        archive='61a749ae01d9cd0a272e0fe1d2a99228a5dfd740be2c7ee53a8e586cb6d6a9f1',
        exe='4e428ea6fd817157df5fcc8e7566ff4f785751fca1dc3575156068529bcb28ea'),
    'head': dict(sha='32787e9bc80a08b452e32c1cce7d0763e8883b73', run=46994436089, artifact=15669835122,
        outer='5a22a6b587cf70ee182176e98b56304737c40507362e94427f2aec9afa2527dc',
        archive='5d2111e20ff1ea47ef705992bd6ce34d6e236438b1eb18f059a33ebbcd7f3edb',
        exe='346b91d2768dc11c310a66297584c3bedeadcd717453bf386a17e1ad7fe5369c'),
    'merge': dict(sha=SOURCE, run=47240889427, artifact=15792559800,
        outer='a8853dd48db2a1a3430b8feb0f3067d33ee74ef796ec064d01dfac8e26d34651',
        archive='16a665065041d005c4b2442b4c339392d267f07f2c9d1b938b47b8699a05a578',
        exe='a74c008d6143035831ae3cce3288e0e029958c2457c857fa28850c63fc42d79e'),
}

def digest(data): return hashlib.sha256(data).hexdigest()
def write_json(path, data): path.write_text(json.dumps(data, indent=2)+'\n')
def output(*cmd, cwd=None): return subprocess.check_output(cmd, cwd=cwd, text=True).strip()
def api(endpoint): return json.loads(output('gh','api','repos/openclaw/bun/'+endpoint))
def fetch(endpoint, path, expected):
    if path.exists() and digest(path.read_bytes())!=expected:
        path.rename(path.with_name(path.name+'.rejected-'+digest(path.read_bytes())[:12]))
    if not path.exists():
        temporary=path.with_name(path.name+'.download')
        accept='application/json' if endpoint.startswith('actions/') else 'application/octet-stream'
        with temporary.open('wb') as f:
            subprocess.run(['gh','api','--allow-escape-sequences','repos/openclaw/bun/'+endpoint,
                            '-H','Accept: '+accept],stdout=f,check=True)
        assert digest(temporary.read_bytes())==expected, str(temporary)
        temporary.rename(path)
    data=path.read_bytes()
    assert digest(data)==expected, str(path)
    return data

def prepare(out):
    admitted={}
    for name, arm in ARMS.items():
        d=out/'inputs'/name;d.mkdir(parents=True,exist_ok=True)
        if 'artifact' in arm:
            m=api('actions/artifacts/'+str(arm['artifact']))
            assert m['id']==arm['artifact'] and not m['expired'] and m['name']=='signed-darwin-x64'
            assert m['workflow_run']['id']==arm['run'] and m['workflow_run']['head_sha']==arm['sha']
            assert m['digest']=='sha256:'+arm['outer']
            raw=fetch('actions/artifacts/'+str(arm['artifact'])+'/zip',d/'artifact.zip',arm['outer'])
            with zipfile.ZipFile(io.BytesIO(raw)) as z: archive=z.read('bun-darwin-x64.zip')
            assert digest(archive)==arm['archive']
            (d/'bun-darwin-x64.zip').write_bytes(archive)
        else:
            m=api('releases/assets/'+str(arm['asset']))
            assert m['id']==arm['asset'] and m['name']=='bun-darwin-x64.zip'
            assert m['digest']=='sha256:'+arm['archive']
            archive=fetch('releases/assets/'+str(arm['asset']),d/'bun-darwin-x64.zip',arm['archive'])
        write_json(d/'metadata.json',m)
        with zipfile.ZipFile(io.BytesIO(archive)) as z: data=z.read('bun-darwin-x64/bun')
        assert digest(data)==arm['exe']
        p=d/'bun';p.write_bytes(data);p.chmod(0o755)
        admitted[name]={**arm,'path':str(p),'executable_size':len(data)}
    write_json(out/'inputs.json',admitted)
    return admitted

def instrumentation(source, out):
    dst=out/'diagnostic-source'
    subprocess.run(['git','clone','--shared','--no-checkout',str(source),str(dst)],check=True)
    subprocess.run(['git','-C',str(dst),'checkout','--detach',SOURCE],check=True)
    for rel in ('node_modules','test/node_modules'):
        (dst/rel).symlink_to(source/rel,target_is_directory=True)
    p=dst/TEST;s=p.read_text()
    changes=[
      ('      const [writer, peer] = side === "client" ? [rawClient, rawServer] : [rawServer, rawClient];',
       '      const [writer, peer] = side === "client" ? [rawClient, rawServer] : [rawServer, rawClient];\n      const diagnostic = { side, phase: "connected", received: 0 };\n      const mark = (phase: string) => { diagnostic.phase = phase; process.stderr.write("PR224_PHASE " + JSON.stringify({ ...diagnostic, time: performance.now() }) + "\\n"); };\n      t.after(() => mark("cleanup-after-" + diagnostic.phase));\n      mark("connected");'),
      ('      assert.strictEqual(callbacks, 0);\n      const first =', '      assert.strictEqual(callbacks, 0);\n      mark("plain-write-pending");\n      const first ='),
      ('      while (received < preamble.length) {', '      mark("prefix-read");\n      while (received < preamble.length) {'),
      ('        received += chunk.length;\n      }\n      const second =', '        received += chunk.length;\n        diagnostic.received = received;\n      }\n      mark("prefix-complete");\n      const second ='),
      ('      await guard(Promise.all([once(client, "secureConnect"), once(server, "secure"), written.promise]));', '      mark("handshake-wait");\n      await guard(Promise.all([once(client, "secureConnect"), once(server, "secure"), written.promise]));\n      mark("handshake-complete");'),
      ('      await guard(Promise.all([ended, replied.promise, requested.promise, ...closed]));', '      mark("stream-completion-wait");\n      await guard(Promise.all([ended, replied.promise, requested.promise, ...closed]));\n      mark("stream-completion-done");'),
    ]
    for old,new in changes:
        assert s.count(old)==1,old
        s=s.replace(old,new)
    p.write_text(s)
    (out/'diagnostic.patch').write_text(output('git','diff','--',TEST,cwd=dst)+'\n')
    return dst

def run(source,out,arms):
    assert platform.system()=='Darwin' and platform.machine()=='x86_64'
    assert output('sysctl','-in','sysctl.proc_translated') in ('0','')
    assert output('git','rev-parse','HEAD',cwd=source)==SOURCE
    assert not output('git','status','--porcelain','--untracked-files=no',cwd=source)
    watched=[TEST,'bun.lock','test/bun.lock','bunfig.toml','test/preload.ts']
    watched += [str(p.relative_to(source)) for p in sorted((source/'test/js/node/tls/fixtures').rglob('*')) if p.is_file()]
    hashes={p:digest((source/p).read_bytes()) for p in watched}
    identities={}
    for name,a in arms.items():
        identity=json.loads(output(a['path'],'-p','JSON.stringify({revision:Bun.revision,versions:process.versions,platform:process.platform,arch:process.arch})'))
        assert identity['revision']==a['sha'] and identity['versions']['webkit']==WEBKIT
        assert identity['platform']=='darwin' and identity['arch']=='x64'
        assert digest(pathlib.Path(a['path']).read_bytes())==a['exe']
        identities[name]=identity
    receipt=dict(source=SOURCE,webkit=WEBKIT,platform=output('uname','-a'),os=output('sw_vers'),
        hardware=output('sysctl','-n','machdep.cpu.brand_string'),source_hashes=hashes,identities=identities,
        node=output('node','--version'),attempts=[])
    def attempt(kind,triplet,name,tree):
        d=out/kind/f'{triplet:02d}'/name;d.mkdir(parents=True,exist_ok=False)
        cmd=[arms[name]['path'],'test',TEST,'--retry=0','--reporter=junit','--reporter-outfile='+str(d/'result.xml')]
        env=dict(os.environ);env.pop('GH_TOKEN',None);env.pop('GITHUB_TOKEN',None)
        env['HOME']=str(d/'home');pathlib.Path(env['HOME']).mkdir()
        start=datetime.datetime.now(datetime.timezone.utc).isoformat();t=time.monotonic()
        with (d/'process.log').open('wb') as log:
            p=subprocess.run(cmd,cwd=tree,env=env,stdout=log,stderr=subprocess.STDOUT)
        item=dict(kind=kind,triplet=triplet,arm=name,command=cmd,cwd=str(tree),start=start,elapsed=time.monotonic()-t,
            exit=p.returncode,log=str(d/'process.log'),log_sha256=digest((d/'process.log').read_bytes()))
        if (d/'result.xml').exists():
            root=ET.parse(d/'result.xml').getroot();cases=list(root.iter('testcase'))
            item.update(cases=len(cases),failures=[{'name':x.get('name'),'failure':ET.tostring(x,encoding='unicode')} for x in cases if x.find('failure') is not None or x.find('error') is not None],skips=sum(x.find('skipped') is not None for x in cases))
        receipt['attempts'].append(item);write_json(out/'receipt.json',receipt)
        print(kind,triplet,name,p.returncode,item.get('cases'),len(item.get('failures',[])),flush=True)
    for i in range(9):
        names=list(ARMS);names=names[i%3:]+names[:i%3]
        for name in names:attempt('control',i+1,name,source)
    if any(a['exit'] or a.get('failures') for a in receipt['attempts']):
        diagnostic=instrumentation(source,out)
        for name in ARMS:attempt('diagnostic',1,name,diagnostic)
    assert hashes=={p:digest((source/p).read_bytes()) for p in watched}
    assert not output('git','status','--porcelain','--untracked-files=no',cwd=source)
    receipt['source_preserved']=True;write_json(out/'receipt.json',receipt)

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('mode',choices=['prepare','run']);p.add_argument('--out',type=pathlib.Path,required=True);p.add_argument('--source',type=pathlib.Path)
    a=p.parse_args();out=a.out.resolve();out.mkdir(parents=True,exist_ok=True)
    if a.mode=='prepare':prepare(out)
    else:run(a.source.resolve(),out,json.loads((out/'inputs.json').read_text()))
