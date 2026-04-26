#!/usr/bin/env node
import { main } from '../attack.js';
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
