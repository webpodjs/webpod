const lib = require('./lib.js');
function add(a, b) {
  const sum = a + b;
  return sum;
}
let total = 0;
for (let i = 0; i < 3; i++) {
  total = add(total, i);
}
console.log('total', total, lib.twice(total));
// a child node: js-debug debugs it too (its bootloader is in the child's NODE_OPTIONS as well)
const child = require('child_process').spawn(process.execPath, [require('path').join(__dirname, 'child.js'), '7'], { stdio: 'inherit' });
child.on('exit', (code) => console.log('child exited', code));
