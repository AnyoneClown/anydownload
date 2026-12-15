"use strict";

// A test whose checks run asynchronously can stop at a promise that never
// settles: Node then finds nothing left to do and exits with code 0, and the
// checks after that point never ran. So such a test calls this after its
// last check:
//
//   require("./support/finished.cjs")();
//
// tests/run-all.cjs loads finish-guard.cjs first, which fails a test file
// that has asynchronous code and exits without having made that call.
const state = { finished: false };

function finished() {
  state.finished = true;
}

finished.state = state;
module.exports = finished;
