import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execFileSync } from 'child_process'
import type { BuildContext } from '../../../src/engine/parser/c-family/build-context'
import { preprocessUnit } from '../../../src/engine/parser/c-family/compiler-preprocess'
import { NativeExtractorSession, parseNativeAstText } from '../../../src/engine/parser/c-family/native-extractor'

// Inject failures into the optional native protocol. Actual fallback parsing always runs the host Clang.
// The synthetic version/cc1 responses keep these negative tests independent of which LLVM is installed.
describe('mixed native frontend failure isolation', function () {
  this.timeout(30_000)
  let root: string
  let src: string
  let helper: string
  let resource: string
  let context: BuildContext

  it('accepts exactly representable wide template values and rejects rounded or misplaced integers', () => {
    const t = (literal: string) => '{"kind":"TemplateArgument","value":' + literal + '}'
    assert.strictEqual(BigInt((parseNativeAstText(t('-9223372036854775808')) as any).value), -(1n << 63n))
    assert.throws(() => parseNativeAstText(t('1208925819614629174706183')), /represented exactly/) // 2^80 + 7
    assert.throws(() => parseNativeAstText('{"offset":-9223372036854775808}'), /outside TemplateArgument/)
    assert.deepStrictEqual(parseNativeAstText('{"string":", 1208925819614629174706183]"}'), {string:', 1208925819614629174706183]'})
  })

  let launcherDir: string
  before(() => {
    // A native, paired test driver delegates regular compilations to the host Clang.
    // Only its version and driver-job inspection are synthetic.
    launcherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-native-protocol-driver-'))
    const source = path.join(launcherDir, 'launcher.c')
    fs.writeFileSync(source, [
      '#include <stdio.h>', '#include <stdlib.h>', '#include <string.h>', '#include <unistd.h>',
      'int main(int argc, char **argv) {',
      '  char *script = malloc(strlen(argv[0]) + 4);',
      '  char **args = calloc((size_t)argc + 2, sizeof(char *));',
      '  if (!script || !args) return 1;',
      '  sprintf(script, "%s.js", argv[0]);',
      '  args[0] = "node"; args[1] = script;',
      '  for (int i=1;i<argc;i++) args[i+1]=argv[i];',
      '  execvp("node", args); return 1;',
      '}',
    ].join('\n'))
    execFileSync('clang', [source, '-o', path.join(launcherDir, 'driver')])
  })
  after(() => fs.rmSync(launcherDir, {recursive:true,force:true}))

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-native-contract-'))
    src = path.join(root, 'input.c')
    helper = path.join(root, 'fault-helper')
    resource = path.join(root, 'resource')
    fs.mkdirSync(resource)
    fs.writeFileSync(src, 'int leaf(void) { return 7; }\nint main(void) { return leaf(); }\n')
    const driver = path.join(root, 'clang')
    const version = 'clang version 23.1.7'
    const triple = 'x86_64-unknown-linux-gnu'
    fs.copyFileSync(path.join(launcherDir, 'driver'), driver)
    fs.writeFileSync(driver + '.js', `#!${process.execPath}
const a=process.argv.slice(2), fs=require('fs')
if(a.includes('--version')) { console.log(${JSON.stringify(version + '\nTarget: ' + triple)}); process.exit(0) }
if(a.includes('-###')) { console.error(${JSON.stringify(' "'+driver+'" "-cc1" "-triple" "' + triple + '" "-resource-dir" "' + resource + '"')}); process.exit(0) }
if(a.includes('-ast-dump=json')) fs.appendFileSync(${JSON.stringify(path.join(root, 'full-dumps'))},'dump\\n')
const r=require('child_process').spawnSync('clang',a,{stdio:'inherit'})
process.exit(r.status ?? 1)
`, {mode: 0o755})
    fs.writeFileSync(helper, `#!${process.execPath}
const fs=require('fs'),path=require('path'),crypto=require('crypto'),args=process.argv.slice(2),fault=process.env.NATIVE_TEST_FAULT
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex')
const caps={schemaVersion:1,driverPath:${JSON.stringify(driver)},llvmVersion:'23.1.7',clangVersion:${JSON.stringify(version)},target:${JSON.stringify(triple)},resourceDir:${JSON.stringify(resource)}}
if(fault?.startsWith('compact-')) caps.compactGraph=true
if(fault?.startsWith('stream-')) {
 caps.compactGraph=true
 caps.persistentC=true
 if(fault!=='stream-legacy') caps.streamGraph=true
}
if(fault?.startsWith('dump-')) caps.dumpMetadata=true
if(args[0]==='--capabilities'){
 if(fault==='version') caps.clangVersion='other vendor clang version 23.1.7'
 if(fault==='llvm') caps.llvmVersion='23.1.5'
 if(fault==='resource') caps.resourceDir=${JSON.stringify(root)}
 console.log(JSON.stringify(caps));process.exit(0)
}
if(args[0]==='--serve-c' || args[0]==='--serve') {
 require('readline').createInterface({input:process.stdin}).on('line',line=>{
   respond(JSON.parse(line).argv.slice(1))
   process.stdout.write(Buffer.from([0]))
 })
} else respond(args)
function respond(args) {
const opt=k=>args[args.indexOf(k)+1]
const dir=opt('--output'),cx=JSON.parse(fs.readFileSync(opt('--context'))),raw=fs.readFileSync(opt('--input'))
if(fault==='crash') { fs.writeFileSync(path.join(dir,'tree.json'),'incomplete'); process.kill(process.pid,'SIGKILL') }
if(fault==='timeout'){ setTimeout(()=>{},30000); return }
if(fault==='edit') { fs.appendFileSync(cx.sourceFile,'/* changed after snapshot */\\n');process.exit(2) }
const doc={...caps,complete:true,status:'complete',unitId:cx.unitId,source:cx.sourceFile,language:cx.language,effectiveTarget:${JSON.stringify(triple)},inputBytes:raw.length,inputSha256:sha(raw),unsupportedReasons:[],unsupportedConstants:{},files:{}}
const payload={'tree.json':{kind:'TranslationUnitDecl',inner:[{kind:'FunctionDecl',id:'x',inner:[{}]}]},'metadata.json':{declarations:[],references:[],unsupported:[]},'constants.json':{}}
if(fault==='dump-unrequested') doc.dumpTransfer=true
if(args.includes('--uast-dump') && fault!=='dump-mismatch'){
 doc.dumpTransfer=true
 const stmt={kind:'CompoundStmt',range:{begin:0,end:[1,1,1]}}
 if(fault==='dump-bad-range') stmt.range.end=[1,1,2]
 if(fault==='dump-declaration') payload['tree.json'].inner[0].range=stmt.range
 else payload['tree.json'].inner[0].inner=[stmt]
}
if(fault==='legacy-dump' && args.includes('--uast-dump')) throw Error('unsupported dump request')
if(args.includes('--compact-graph')) {
 doc.graphTransfer=fault!=='compact-mismatch'
 const end=fault==='compact-flag'?[1,1,2]:fault==='compact-length'?[1,raw.length]:[1,1,1]
 payload['tree.json'].inner[0].inner=[{kind:'CompoundStmt',range:{begin:fault==='compact-offset'?-1:0,end}}]
}
if(fault==='nested') payload['tree.json'].inner[0].inner=[{inner:17}]
if(fault==='nested-location') payload['tree.json'].inner[0].loc={
 spellingLoc:{offset:0}, expansionLoc:{includedFrom:{offset:raw.length,tokLen:1}}}
if(fault==='wrong-cast') payload['tree.json'].inner[0].yasaUnsignedWidening=true
if(fault==='wrong-sequence') payload['tree.json'].inner[0].yasaSequenceElement='vector'
if(fault==='wrong-return-owner') payload['tree.json'].inner[0].yasaReturnsLValue=true
if(fault==='wrong-return-type') payload['tree.json'].inner=[{
  kind:'CXXMethodDecl',id:'0x23',yasaVirtual:false,type:{qualType:'slot (int)'},yasaReturnsLValue:'true'}]
if(fault==='wrong-map') payload['tree.json'].inner[0].yasaMapKey={method:'0x3',value:'name'}
if(fault==='wrong-overrides') payload['tree.json'].inner[0].yasaOverrides=[]
if(fault==='wrong-record') payload['tree.json'].inner[0].yasaInitRecord='0x24'
if(fault==='external-site') payload['tree.json'].inner[0].inner=[{kind:'MemberExpr',referencedMemberDecl:'0x7',yasaExternalField:{begin:3,nameOffset:1}}]
if(fault==='external-slot') payload['tree.json'].inner[0].inner=[{kind:'MemberExpr',name:'_',referencedMemberDecl:'0x7',yasaExternalField:{begin:1,nameOffset:1,slot:0}}]
if(fault==='external-count'||fault==='external-label') payload['tree.json'].inner[0].inner=[{kind:'InitListExpr',yasaInitRecord:'0x23',inner:[{}],yasaExternalLayout:fault==='external-count'?['a','b']:['<anonymous-field:0>']}]
if(fault==='wrong-length') payload['tree.json'].inner[0].yasaPackLength=1
if(fault==='bad-length') payload['tree.json'].inner[0].inner=[{kind:'SizeOfPackExpr',name:'P',yasaPackLength:-1}]
if(fault==='bad-record-id') payload['tree.json'].inner[0].inner=[{kind:'InitListExpr',id:'0x23',yasaInitRecord:'0x0'}]
if(fault==='named-anonymous') payload['tree.json'].inner[0].inner=[{kind:'FieldDecl',name:'_',id:'0x23',isImplicit:true,yasaAnonymousField:true}]
if(fault==='bad-override-id'||fault==='recursive-override') payload['tree.json'].inner[0].inner=[{
  kind:'CXXMethodDecl',id:'0x23',yasaVirtual:true,yasaOverrides:[fault==='recursive-override'?'0x23':17]}]
if(fault==='bad-map-key'||fault==='map-method') payload['tree.json'].inner[0].inner=[{
  kind:'CXXOperatorCallExpr',valueCategory:'lvalue',yasaMapKey:{method:'0x3',value:fault==='bad-map-key'?17:'name'},
  inner:[{kind:'ImplicitCastExpr',inner:[{kind:'DeclRefExpr',referencedDecl:{
    id:fault==='map-method'?'0x4':'0x3',kind:'CXXMethodDecl',name:'operator[]'}}]}, {kind:'DeclRefExpr'}, {kind:'MaterializeTemporaryExpr'}]}]
if(fault==='fake-instantiation') payload['tree.json'].inner[0].inner=[{
  kind:'IntegerLiteral',id:'0x23',value:'3',yasaTemplateInstance:'implicit'}]
if(fault==='bad-instantiation') payload['tree.json'].inner[0].yasaTemplateInstance='synthetic'
if(fault==='fake-sequence') payload['tree.json'].inner[0].inner=[{
  kind:'CXXMethodDecl',name:'at',id:'0x23',yasaVirtual:false,yasaSequenceElement:'custom',type:{qualType:'char &(int)'}}]
if(fault==='saved-size') payload['tree.json'].inner[0].inner=[{
 kind:'UnaryExprOrTypeTraitExpr',name:'sizeof',yasaVlaBounds:['invalid']
}]
if(fault.startsWith('size-')) payload['tree.json'].inner[0].inner=[{
 kind:'UnaryExprOrTypeTraitExpr',name:fault==='size-align'?'alignof':'sizeof',
 yasaVlaSize:fault==='size-type'?'type':'expression',
 inner:fault==='size-empty'?[]:[{kind:'IntegerLiteral'}]
}]
if(fault==='capture-count'||fault==='capture-name'||fault==='capture-duplicate'||fault==='capture-kind')
 payload['tree.json'].inner[0].inner=[{
   kind:fault==='capture-kind'?'CallExpr':'LambdaExpr',inner:[{kind:'IntegerLiteral'},{kind:'IntegerLiteral'}],
   yasaInitCaptures:fault==='capture-count'?['a']:fault==='capture-name'?['a',1]:fault==='capture-kind'?['a',null]:['a','a']
 }]
if(fault.startsWith('vla-')) {
 const size={kind:'YasaVariableArrayBound',declarationId:'0x1',dimension:0,inner:[{kind:'DeclRefExpr'}]}
 const owner={kind:'VarDecl',id:fault==='vla-wrong-owner'?'0x2':'0x1'}
 const bounds=fault==='vla-duplicate'?[size,size]:[size]
 payload['tree.json'].inner[0].inner=[{kind:fault==='vla-parent'?'CompoundStmt':'DeclStmt',inner:[...bounds,owner]}]
}
if(fault.startsWith('fold-')) payload['tree.json'].inner[0].inner=[{
 kind:'CXXFoldExpr',inner:[{},{},{kind:'DeclRefExpr'}],
 yasaFold:{operator:fault==='fold-operator'?'!':',', direction:fault==='fold-side'?'right':'left'}
}]
if(fault.startsWith('source-site-')) payload['tree.json'].inner[0].inner=[{
 kind:fault==='source-site-kind'?'IntegerLiteral':'SourceLocExpr',type:{qualType:'unsigned int'},valueCategory:'prvalue',
 yasaSourceLocation:{kind:fault==='source-site-column'?'column':'line',value:fault==='source-site-range'?-5:38}
}]
if(fault.startsWith('trait-')) payload['tree.json'].inner[0].inner=[{
 kind:fault==='trait-kind'?'IntegerLiteral':'TypeTraitExpr',type:{qualType:'bool'},valueCategory:'prvalue',
 isValueDependent:fault==='trait-dependent',yasaTraitResult:fault==='trait-string'?'false':false
}]
if(fault==='bad-proof') payload['tree.json'].inner[0].inner=[{kind:'ImplicitCastExpr',castKind:'IntegralCast',yasaUnsignedWidening:'true'}]
if(fault==='signed-range'||fault==='signed-type'||fault==='signed-conflict') payload['tree.json'].inner[0].inner=[{
 kind:'ImplicitCastExpr',castKind:'IntegralCast',yasaSignedCastBits:fault==='signed-range'?64:32,
 yasaUnsignedWidening:fault==='signed-conflict'?true:undefined,type:{qualType:'int'},
 inner:[{kind:'DeclRefExpr',type:{qualType:fault==='signed-type'?'float':'unsigned int'}}]}]
if(fault==='wrong-template') payload['tree.json'].inner[0].yasaDefaultTemplate={declarationId:'0x7',kind:'CXXRecordDecl',qualifiedName:'Value'}
if(fault==='bad-template') payload['tree.json'].inner[0].inner=[{kind:'TemplateTemplateParmDecl',defaultArg:{},yasaDefaultTemplate:{declarationId:'0x0',kind:'CXXRecordDecl',qualifiedName:'Value'}}]
if(fault==='range') payload['tree.json'].inner[0].range={begin:{offset:0},end:{offset:raw.length+1}}
if(fault==='filler') payload['tree.json'].inner[0].array_filler={kind:'Broken'}
if(fault==='optional') payload['metadata.json'].declarations=[{id:'x',kind:'FunctionDecl',name:'x',type:'int ()',offset:0,range:{begin:0,end:1},scopeNames:[],languageLinkage:'C',hasBody:false,mangledName:17}]
if(fault==='metadata') payload['metadata.json'].references=[{offset:raw.length+1,end:4,declarationId:'x',name:'x'}]
const stream=args.includes('--stream-graph')
if(stream && !caps.streamGraph) throw Error('unsupported stream request')
if(!stream || fault==='stream-mode') delete doc.streamGraph
for (const [name,value] of Object.entries(payload)) {
 const bytes=Buffer.from(JSON.stringify(value)+(stream?'\\n':''))
 if(stream) process.stdout.write(bytes)
 else fs.writeFileSync(path.join(dir,name),bytes)
 doc.files[name]={size:bytes.length,sha256:sha(bytes)}
}
if(fault==='stream-size') doc.files['metadata.json'].size++
if(fault==='stream-hash') doc.files['constants.json'].sha256='0'.repeat(64)
if(fault==='stream-budget') doc.files['tree.json'].size=96*1024*1024
if(fault==='target') doc.effectiveTarget='aarch64-unknown-linux-gnu'
if(fault==='input') doc.inputSha256='0'.repeat(64)
if(fault==='hash') doc.files['constants.json'].sha256='0'.repeat(64)
if(fault==='budget') doc.files['metadata.json'].size=128*1024*1024
if(fault==='truncated') fs.truncateSync(path.join(dir,'tree.json'),4)
if(fault==='incomplete') doc.complete=false
fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(doc))
}
`, {mode: 0o755})
    context = {
      entryId: 'entry', unitId: 'unit', profileId: 'profile', domainId: 'app', directory: root, sourceFile: src,
      argv: [driver, '-std=c17', '-c', src], language: 'c', standard: 'c17', environment: {},
    }
  })
  afterEach(() => fs.rmSync(root, {recursive:true,force:true}))

  for (const [fault, reason] of [
    ['missing', /ENOENT/], ['version', /version or default target mismatch/], ['llvm', /capabilities or schema/],
    ['resource', /resource directory/], ['target', /target or translation unit/], ['input', /translation unit mismatch/],
    ['crash', /SIGKILL/], ['timeout', /SIGKILL|ETIMEDOUT/], ['hash', /hash or size mismatch/],
    ['budget', /budget/], ['truncated', /size mismatch/], ['nested', /Invalid native AST/],
    ['nested-location', /Invalid native AST/],
    ['wrong-cast', /Invalid native AST/], ['bad-proof', /Invalid native AST/],
    ['wrong-sequence', /Invalid native AST/], ['fake-sequence', /Invalid native AST/],
    ['wrong-map', /Invalid native AST/], ['bad-map-key', /Invalid native AST/], ['map-method', /Invalid native AST/],
    ['wrong-overrides', /Invalid native AST/], ['bad-override-id', /Invalid native AST/], ['recursive-override', /Invalid native AST/],
    ['wrong-return-owner', /Invalid native AST/], ['wrong-return-type', /Invalid native AST/],
    ['wrong-record', /Invalid native AST/], ['bad-record-id', /Invalid native AST/], ['named-anonymous', /Invalid native AST/],
    ['external-site', /Invalid native AST/], ['external-slot', /Invalid native AST/],
    ['external-count', /Invalid native AST/], ['external-label', /Invalid native AST/],
    ['wrong-length', /Invalid native AST/], ['bad-length', /Invalid native AST/],
    ['fake-instantiation', /Invalid native AST/], ['bad-instantiation', /Invalid native AST/],
    ['trait-kind', /Invalid native AST/], ['trait-string', /Invalid native AST/], ['trait-dependent', /Invalid native AST/],
    ['fold-operator', /Invalid native AST/], ['fold-side', /Invalid native AST/],
    ['source-site-kind', /Invalid native AST/], ['source-site-column', /Invalid native AST/], ['source-site-range', /Invalid native AST/],
    ['size-type', /Invalid native AST/], ['size-align', /Invalid native AST/], ['size-empty', /Invalid native AST/],
    ['saved-size', /Invalid native AST/],
    ['capture-count', /Invalid native AST/], ['capture-name', /Invalid native AST/],
    ['capture-kind', /Invalid native AST/], ['capture-duplicate', /Invalid native AST/],
    ['signed-range', /Invalid native AST/], ['signed-type', /Invalid native AST/],
    ['signed-conflict', /Invalid native AST/],
    ['vla-parent', /Invalid native AST/], ['vla-wrong-owner', /Invalid native AST/], ['vla-duplicate', /Invalid native AST/],
    ['wrong-template', /Invalid native AST/], ['bad-template', /Invalid native AST/],
    ['metadata', /declaration metadata/], ['optional', /declaration metadata/], ['range', /Invalid native AST/], ['filler', /Invalid native AST/], ['incomplete', /incomplete contract/],
    ['compact-flag', /Invalid native AST/], ['compact-length', /Invalid native AST/],
    ['compact-offset', /Invalid native AST/], ['compact-mismatch', /Unexpected native graph transfer/],
    ['dump-unrequested', /Unexpected native dump transfer/], ['dump-mismatch', /Unexpected native dump transfer/],
    ['dump-bad-range', /Invalid native AST/], ['dump-declaration', /Invalid native AST/],
    ['adapter', /native UAST adapter rejected/],
  ] as const) {
    it(`runs the original CLI on a fresh unit after ${fault}`, async () => {
      context.environment.NATIVE_TEST_FAULT = fault
      if (fault === 'timeout') context.timeoutMs = 2000
      const native = new NativeExtractorSession('auto', fault === 'missing' ? helper + '-missing' : helper,
        [], false, undefined, fault.startsWith('compact-'))
      const result = await preprocessUnit(context, path.join(root,'units'), undefined, undefined, undefined, undefined, native,
        async () => { throw new Error('native UAST adapter rejected') },
        fault.startsWith('dump-') && fault !== 'dump-unrequested' ? 'dump' : 'analysis')
      assert.strictEqual(result.status,'prepared',JSON.stringify(result.diagnostics))
      assert.strictEqual(result.frontend?.actual,'cli-fallback')
      assert.match(result.frontend!.reason!,reason)
      assert.ok(result.frontend!.totalMs >= result.frontend!.nativeAttemptMs + result.frontend!.fallbackMs)
      assert.ok(result.metadata?.declarations.some(d => d.name === 'leaf' && d.hasBody))
      assert.strictEqual(result.nativeConstants, undefined)
      assert.ok(fs.existsSync(path.join(result.directory,'compiler-ast.json')))
      assert.ok(!fs.existsSync(path.join(result.directory,'native')))
      assert.strictEqual(fs.readFileSync(path.join(root,'full-dumps'),'utf8'),'dump\n')
    })
  }

  for (const [fault, reason] of [
    ['stream-size', /Native stream length mismatch/],
    ['stream-hash', /hash or size mismatch: constants\.json/],
    ['stream-budget', /bounded JSON input budget/],
    ['stream-mode', /Unexpected native stream mode/],
    ['stream-ok', null],
    ['stream-legacy', null],
  ] as const) {
    it(`checks the resident graph protocol and falls back only on failure (${fault})`, async () => {
      context.environment.NATIVE_TEST_FAULT = fault
      const native = new NativeExtractorSession('auto', helper, [], true, undefined, true, true)
      try {
        const result = await preprocessUnit(context, path.join(root, 'units'), undefined, undefined,
          undefined, undefined, native, async () => {})
        assert.strictEqual(result.status, 'prepared', JSON.stringify(result.diagnostics))
        const dumps = path.join(root, 'full-dumps')
        if (reason) {
          assert.strictEqual(result.frontend?.actual, 'cli-fallback')
          assert.match(result.frontend!.reason!, reason)
          assert.strictEqual(fs.readFileSync(dumps, 'utf8'), 'dump\n')
          assert.ok(result.metadata?.declarations.some(d => d.name === 'leaf' && d.hasBody))
          assert.ok(!fs.existsSync(path.join(result.directory, 'native')))
        } else {
          assert.strictEqual(result.frontend?.actual, 'native', result.frontend?.reason)
          assert.strictEqual(result.timings?.streamedGraphUnits, fault === 'stream-ok' ? 1 : undefined)
          assert.strictEqual(fs.existsSync(path.join(result.directory, 'native/tree.json')), fault === 'stream-legacy')
          assert.ok(!fs.existsSync(dumps))
        }
      } finally {
        await native.close()
      }
    })
  }

  for (const fault of ['dump-ok', 'legacy-dump']) {
    it(`negotiates only compatible metadata for standalone export (${fault})`, async () => {
      context.environment.NATIVE_TEST_FAULT = fault
      const native = new NativeExtractorSession('required', helper, [])
      const result = await preprocessUnit(context, path.join(root, 'units'), undefined, undefined,
        async () => {}, undefined, native, undefined, 'dump')
      assert.strictEqual(result.frontend?.actual, 'native', JSON.stringify(result.diagnostics))
      assert.strictEqual(result.timings?.dumpMetadataUnits, fault === 'dump-ok' ? 1 : undefined)
      await native.close()
    })
  }

  for (const kind of ['script', 'forwarding-executable']) {
    it(`falls back for an unpaired ${kind} that injects a hidden semantic flag`, async () => {
      const paired = context.argv[0]
      const dir = path.join(root, 'wrapper')
      fs.mkdirSync(dir)
      const wrapper = path.join(dir, 'clang')
      const script = fs.readFileSync(paired + '.js', 'utf8').replace("spawnSync('clang',a,", "spawnSync('clang',['-funsigned-char',...a],")
      if (kind === 'script') fs.writeFileSync(wrapper, script, {mode:0o755})
      else {
        fs.copyFileSync(paired, wrapper)
        fs.writeFileSync(wrapper + '.js', script)
      }
      context.argv[0] = wrapper
      const result = await preprocessUnit(context, path.join(root, 'units'), undefined, undefined, undefined, undefined,
        new NativeExtractorSession('auto', helper, []), async () => {})
      assert.strictEqual(result.status, 'prepared')
      assert.strictEqual(result.frontend?.actual, 'cli-fallback')
      assert.match(result.frontend!.reason!, /driver script|different compiler executable/)
      assert.ok(result.metadata?.declarations.some(d=>d.name==='leaf'))
    })
  }

  it('records a required-mode failure without running the full AST fallback', async () => {
    context.environment.NATIVE_TEST_FAULT='crash'
    const result=await preprocessUnit(context,path.join(root,'units'),undefined,undefined,undefined,undefined,
      new NativeExtractorSession('required',helper,[]), async () => {})
    assert.strictEqual(result.status,'failed')
    assert.strictEqual(result.frontend?.actual,'failed')
    assert.match(result.frontend!.reason!,/SIGKILL/)
    assert.ok(!fs.existsSync(path.join(root,'full-dumps')))
  })

  it('rejects a source edit between the native snapshot and an otherwise successful CLI retry',async () => {
    context.environment.NATIVE_TEST_FAULT='edit'
    const result=await preprocessUnit(context,path.join(root,'units'),undefined,undefined,undefined,undefined,
      new NativeExtractorSession('auto',helper,[]), async () => {})
    assert.strictEqual(result.status,'failed')
    assert.ok(result.diagnostics.some(d=>d.code==='input_changed'))
  })
})
