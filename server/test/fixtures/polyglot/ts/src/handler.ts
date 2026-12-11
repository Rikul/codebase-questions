import { Router } from 'express';
import { Billing } from './billing';

export const router = Router();
const billing = new Billing();

router.post('/charge', async (req, res) => {
  res.json(await billing.charge(req.body.amount));
});
