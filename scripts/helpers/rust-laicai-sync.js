// The order sync of the Rust server behind the face of mac-app/laicai-sync.js, for scripts/test-laicai-sync.js: the calls go
// through two pipes to server-rs/examples/laicai_sync.rs and are waited for, because the test expects its answers at once.
//
//   cargo build --release --examples --manifest-path server-rs/Cargo.toml
//   OTS_RUST_EXAMPLES=server-rs/target/release/examples node scripts/test-laicai-sync.js
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// databaseFile() names the open database; folder holds the pictures; url is 来财's stand-in.
function createRustLaicaiSync({ now, rust:{ databaseFile, folder, url } }) {
  const pipes = fs.mkdtempSync(path.join(os.tmpdir(), 'ots-laicai-rust-'));
  const [input, output] = ['in', 'out'].map(name => {
    const file = path.join(pipes, name);
    execFileSync('mkfifo', [file]);
    return fs.openSync(file, 'r+');
  });
  const child = spawn(path.join(path.resolve(process.env.OTS_RUST_EXAMPLES), 'laicai_sync'), [folder, url], { stdio:[input, output, 'inherit'] });
  child.on('error', error => { throw error; });
  child.unref();
  const chunk = Buffer.alloc(64 * 1024);
  function call(name, more = {}) {
    fs.writeSync(input, `${JSON.stringify({ call:name, clock:now(), database:databaseFile(), ...more })}\n`);
    const parts = [];
    do parts.push(Buffer.from(chunk.subarray(0, fs.readSync(output, chunk)))); while (parts.at(-1).at(-1) !== 10);
    const { value, error } = JSON.parse(Buffer.concat(parts));
    if (error !== undefined) throw new Error(error);
    return value;
  }
  return {
    setOn:on => call('setOn', { on }),
    status:order => call('status', { order }),
    answer:body => call('answer', { body }),
    retry:body => call('retry', { body }),
    afterSave:body => { call('afterSave', { body }); },
    beforeRestore:() => call('beforeRestore'),
    afterRestore:() => { call('afterRestore'); },
    resume:() => { call('resume'); },
    async trial() {
      call('trial');
      for (;;) {
        await pause(10);
        const result = call('trialResult');
        if (!result.running) return result;
      }
    },
    async idle() { while (call('isBusy').busy) await pause(5); },
    close() {
      child.kill('SIGKILL');
      [input, output].forEach(fd => fs.closeSync(fd));
      fs.rmSync(pipes, { recursive:true, force:true });
    }
  };
}

module.exports = { createRustLaicaiSync };
