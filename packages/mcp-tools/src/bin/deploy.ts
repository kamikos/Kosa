#!/usr/bin/env node
import { main } from '../deploy.js';
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
