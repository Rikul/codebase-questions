import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_KEY ?? '');

export class Billing {
  async charge(amount: number) {
    this.audit(amount);
    return stripe.charges.create({ amount });
  }

  private audit(amount: number) {
    return amount > 0;
  }
}
