// Windows uses the packaged HTTPS login. Leave machine-specific tunnel details on the build Mac.
const {build} = require('./package.json');
module.exports = {
  ...build,
  files: build.files.filter(file => file !== 'server.json'),
  extraMetadata:{version:'1.0.13'},
  directories:{output:'dist/release-1.0.13/windows'},
  artifactName:'V32-${version}-${arch}.${ext}',
  win:{target:['zip','nsis'],signExecutable:false},
  nsis:{oneClick:false,perMachine:false,allowToChangeInstallationDirectory:true,include:null},
};
