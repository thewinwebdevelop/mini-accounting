// Loaded into the test server with --import so it lives on another day. Time still passes.
const shift=Date.parse(process.env.TEST_CLOCK)-Date.now();
const Real=Date;
globalThis.Date=class Date extends Real {
  constructor(...args) { args.length?super(...args):super(Real.now()+shift) }
  static now() { return Real.now()+shift }
};
