import { Controller, Get, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { all, db, hash, sql, one } from '../../packages/database/index';
import { requireThat } from '../../packages/contracts/index';
import { role, type R } from './http';
@Controller('admin/receipts')
export class ReceiptController {
  @Get() list(@Req() r: R) {
    const u = role(r, 'admin');
    return all(
      db,
      sql`select m.id,m.provider,m.model,m.task_id,m.state,m.created_at from model_call m join task t on t.id=m.task_id where t.tenant_id=${u.tenant} and t.status in ('failed','cancelled') and m.state in ('unknown','started') order by m.created_at limit 100`,
    );
  }
  // An explicit provider non-execution confirmation unlocks a separate retry.
  // No credentials, model replies, or original prompts are returned or logged.
  @Post(':receipt/confirm-not-run') check(@Req() r: R) {
    const u = role(r, 'admin'),
      key = z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(r.params.receipt);
    const b = z
      .object({ evidence: z.string().trim().min(8).max(300), confirmedNotExecuted: z.literal(true) })
      .strict()
      .parse(r.body);
    return db.transaction(async (tx) => {
      const receipt = await one(
        tx,
        sql`select m.task_id from model_call m join task t on t.id=m.task_id where t.tenant_id=${u.tenant} and m.id=${key} and t.status in ('failed','cancelled') and m.state in ('started','unknown') for update of m,t`,
      );
      requireThat(receipt, 'CHECK_NOT_ALLOWED', 409);
      await tx.execute(
        sql`insert into provider_check(receipt,task_id,reviewer,evidence_digest) values(${key},${receipt.task_id},${u.id},${hash(b.evidence)})`,
      );
      await tx.execute(
        sql`insert into audit(actor,action,resource) values(${u.id},'confirmed-not-executed',${receipt.task_id})`,
      );
      await tx.execute(sql`delete from model_call where id=${key}`);
      return { released: true, taskId: receipt.task_id };
    });
  }
}
