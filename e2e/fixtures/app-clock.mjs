// Starts the app under test at E2E_NOW; its clock runs on from there.
const offset = Date.parse(process.env.E2E_NOW) - Date.now();
const RealDate = Date;

globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [RealDate.now() + offset])); }
  static now() { return RealDate.now() + offset; }
};
