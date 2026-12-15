const {build} = require('./package.json');
module.exports = {
  ...build,
  files: build.files.filter(file => file !== 'server.json'),
  extraMetadata: {version:'1.0.21'},
  directories: {output:'dist/release-1.0.21'},
  artifactName:'Gecko.v2-Build-${version}-mac-${arch}.${ext}',
  mac:{...build.mac,target:['zip']},
};
