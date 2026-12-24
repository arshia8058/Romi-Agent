#!/usr/bin/env node
// Node SEA single-file binary: esbuild bundle -> blob -> postject inject into node copy -> strip.
import {execFileSync} from 'child_process';import fs from 'fs';import path from 'path';
const root=path.resolve(import.meta.dirname,'..');process.chdir(root);
const arch=process.arch==='arm64'?'arm64':'x64';
const out=`dist/romi-agent-linux-${arch}`;
execFileSync('npx',['esbuild','dist/main.js','--bundle','--platform=node','--target=node24','--format=cjs','--minify','--outfile=dist/bundle.cjs'],{stdio:'inherit'});
fs.writeFileSync('dist/sea-config.json',JSON.stringify({main:'dist/bundle.cjs',output:'dist/sea.blob',disableExperimentalSEAWarning:true,useSnapshot:false,useCodeCache:false}));
execFileSync(process.execPath,['--experimental-sea-config','dist/sea-config.json'],{stdio:'inherit'});
fs.copyFileSync(process.execPath,out);
// Strip BEFORE injection: stripping after postject corrupts the SEA blob (verified: segfault).
try{execFileSync('strip',[out])}catch{console.warn('strip not available, keeping unstripped')}
execFileSync('npx',['postject',out,'NODE_SEA_BLOB','dist/sea.blob','--sentinel-fuse','NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'],{stdio:'inherit'});
fs.chmodSync(out,0o755);
const size=fs.statSync(out).size;
console.log(`SEA binary: ${out}  ${(size/1048576).toFixed(1)} MiB (${size} bytes)`);
