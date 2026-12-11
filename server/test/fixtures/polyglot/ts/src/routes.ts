import { Router } from 'express';
import { checkout } from './checkout';

export const router = Router();

router.post(
  '/checkout',
  checkout,
);
