const {build} = require('./package.json');
module.exports = {
  ...build,
  files: build.files.filter(file => file !== 'server.json'),
  extraMetadata: {version:'1.0.20'},
  directories: {output:'dist/release-1.0.20'},
  artifactName:'V32-${version}-mac-${arch}.${ext}',
  mac:{...build.mac,target:['zip']},
};
