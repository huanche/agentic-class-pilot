// Operator-only, no anonymous administrator registration or default password.
import { register } from '../../packages/auth/index';
import { pool } from '../../packages/database/index';
import { z } from 'zod';
import { profile } from '../../packages/config/index';
try {
  if (profile === 'production') throw Error('Local bootstrap only');
  const email = z.string().email().safeParse(process.env.PILOT_ADMIN_EMAIL);
  const secret = process.env.PILOT_ADMIN_PASSWORD;
  if (!email.success || !secret || secret.length < 16)
    throw Error('Set PILOT_ADMIN_EMAIL and PILOT_ADMIN_PASSWORD (minimum 16 characters)');
  await register(email.data, secret, 'admin');
  console.log('Created local administrator');
} finally {
  await pool.end();
}
