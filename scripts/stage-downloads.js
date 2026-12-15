'use strict';
// Run after the Mac, Windows and Android build commands have finished.
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {releases}=require('../backend/downloads');
const root=path.join(__dirname,'..');
const dir=path.join(root,'backend/dist/downloads');
fs.mkdirSync(dir,{recursive:true});
const files=releases.map(({platform,version,file})=>{
  const source=path.join(root,platform==='Android'?'android/dist':'desktop/dist/release-'+version,platform==='Windows'?'windows':'',file);
  if(!fs.statSync(source).isFile()||fs.statSync(source).size<(platform==='Android'?100000:10000000)) throw Error('Incomplete build '+source);
  return {source,file};
});
const hashes=[];
for(const {source,file} of files) {
  const target=path.join(dir,file);
  fs.copyFileSync(source,target+'.part');
  fs.renameSync(target+'.part',target);
  hashes.push(createHash('sha256').update(fs.readFileSync(target)).digest('hex')+'  '+file);
}
fs.writeFileSync(path.join(dir,'SHA256SUMS.txt'),hashes.join('\n')+'\n');
console.log('Staged',files.length,'installers in',dir);
