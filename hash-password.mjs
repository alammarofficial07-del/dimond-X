#!/usr/bin/env node
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { hashPassword } from "../src/authCore.ts";

async function main() {
  const argPassword = process.argv[2];
  let password = argPassword;

  if (!password) {
    const rl = readline.createInterface({ input, output });
    try {
      password = await rl.question("Enter admin password (min 8 characters): ");
    } finally {
      rl.close();
    }
  }

  const hash = await hashPassword(password);
  console.log("\nCopy this value into Hugging Face Space Secret `ADMIN_PASSWORD_HASH`:\n");
  console.log(hash);
}

main().catch((err) => {
  console.error(err.message || "Failed to hash password");
  process.exit(1);
});
