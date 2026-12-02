const fs = require('fs');
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/index.js', "const pad = require('left-pad');\nexports.greet = (n) => 'hi ' + pad(n, 6, '.');\n");
console.log('lib built', process.cwd().split('/').slice(-2).join('/'));
