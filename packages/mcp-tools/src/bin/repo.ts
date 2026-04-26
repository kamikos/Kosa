#!/usr/bin/env node
import { main } from '../repo.js';
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
