import type { Transaction } from '../types';
import { generateTransactionId } from './utils';

const DAY_MS = 1000 * 60 * 60 * 24;

// Calendar date ("YYYY-MM-DD") for a year/month/day, computed in UTC so the
// generated data does not shift with the local timezone.
function calendarDate(year: number, month: number, day: number): string {
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
}

// Calendar date `days` after a "YYYY-MM-DD" date
function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

// Recurring subscriptions that appear monthly
const subscriptions = [
  { description: 'Netflix Subscription', amount: 15.99, dayOfMonth: 5 },
  { description: 'Spotify Premium', amount: 10.99, dayOfMonth: 1 },
  { description: 'Amazon Prime', amount: 14.99, dayOfMonth: 15 },
  { description: 'Adobe Creative Cloud', amount: 54.99, dayOfMonth: 20 },
  { description: 'GOOGLE *YOUTUBEPREMIUM', amount: 7.99, dayOfMonth: 26 },
  { description: 'Apple iCloud Storage', amount: 2.99, dayOfMonth: 8 },
  { description: 'The New York Times Digital', amount: 17.00, dayOfMonth: 12 },
];

// Various merchants for different categories
const merchants = {
  groceries: [
    'SAFEWAY #1234',
    'WHOLE FOODS MARKET',
    'TRADER JOES #089',
    'COSTCO WHSE #0123',
    'TARGET',
    'KROGER',
    'ALDI',
  ],
  restaurants: [
    'STARBUCKS',
    'CHIPOTLE MEXICAN GRILL',
    'PANERA BREAD',
    'MCDONALD\'S',
    'OLIVE GARDEN',
    'TACO BELL',
    'SUBWAY',
    'PIZZA HUT',
    'DOMINOS PIZZA',
    'IN-N-OUT BURGER',
  ],
  gas: [
    'SHELL OIL',
    'CHEVRON',
    'ARCO',
    '76 GAS STATION',
    'EXXONMOBIL',
  ],
  shopping: [
    'AMAZON.COM',
    'BEST BUY',
    'WALMART',
    'TARGET',
    'HOME DEPOT',
    'IKEA',
    'KOHLS',
  ],
  entertainment: [
    'AMC THEATERS',
    'REGAL CINEMAS',
    'STEAM GAMES',
    'APPLE.COM/BILL',
    'PLAYSTATION NETWORK',
  ],
  utilities: [
    'PG&E ELECTRIC',
    'COMCAST CABLE',
    'AT&T WIRELESS',
    'WATER COMPANY',
  ],
  transportation: [
    'UBER TRIP',
    'LYFT RIDE',
    'BART CLIPPER',
    'AMTRAK',
  ],
  healthcare: [
    'CVS PHARMACY',
    'WALGREENS',
    'KAISER PERMANENTE',
    'DENTAL OFFICE',
  ],
};

// Generate random amount within a range
function randomAmount(min: number, max: number): number {
  return Math.round((Math.random() * (max - min) + min) * 100) / 100;
}

// Pick random item from array
function randomPick<T>(array: T[]): T {
  return array[Math.floor(Math.random() * array.length)];
}

export async function generateSampleData(): Promise<Transaction[]> {
  const transactions: Transaction[] = [];
  const startDate = calendarDate(2025, 0, 1); // January 1, 2025
  const endDate = calendarDate(2025, 11, 31); // December 31, 2025

  // Generate monthly subscriptions for all 12 months
  for (let month = 0; month < 12; month++) {
    for (const sub of subscriptions) {
      const date = calendarDate(2025, month, sub.dayOfMonth);
      if (date >= startDate && date <= endDate) {
        const transaction: Transaction = {
          id: await generateTransactionId({
            date,
            amount: sub.amount,
            description: sub.description
          }),
          date,
          description: sub.description,
          amount: sub.amount,
          type: 'DEBIT',
          isExcluded: false,
          source: 'CSV',
          sourceFile: 'sample-data.csv',
          isManuallyCategorized: false,
        };
        transactions.push(transaction);
      }
    }
  }

  // Generate random transactions throughout the year
  // Target ~200 transactions total, we have 84 subscription transactions (7 * 12)
  // So we need ~116 more random transactions
  const randomTransactionsCount = 116;
  const daysBetween =
    Math.round((Date.parse(endDate) - Date.parse(startDate)) / DAY_MS) + 1;

  // Counts of identical date/amount/description tuples, so two randomly
  // generated same-day charges at the same merchant stay distinct.
  const occurrences = new Map<string, number>();

  for (let i = 0; i < randomTransactionsCount; i++) {
    const randomDay = Math.floor(Math.random() * daysBetween);
    const date = addDays(startDate, randomDay);

    // Pick a random category and merchant
    const categories = Object.keys(merchants) as Array<keyof typeof merchants>;
    const category = randomPick(categories);
    const merchantList = merchants[category];
    const merchant = randomPick(merchantList);

    // Generate amount based on category
    let amount: number;
    switch (category) {
      case 'groceries':
        amount = randomAmount(25, 150);
        break;
      case 'restaurants':
        amount = randomAmount(8, 75);
        break;
      case 'gas':
        amount = randomAmount(30, 80);
        break;
      case 'shopping':
        amount = randomAmount(15, 300);
        break;
      case 'entertainment':
        amount = randomAmount(10, 60);
        break;
      case 'utilities':
        amount = randomAmount(50, 200);
        break;
      case 'transportation':
        amount = randomAmount(8, 45);
        break;
      case 'healthcare':
        amount = randomAmount(10, 150);
        break;
      default:
        amount = randomAmount(10, 100);
    }

    const tupleKey = `${date}_${amount}_${merchant}`;
    const occurrence = occurrences.get(tupleKey) ?? 0;
    occurrences.set(tupleKey, occurrence + 1);

    const transaction: Transaction = {
      id: await generateTransactionId({
        date,
        amount,
        description: merchant,
        occurrence
      }),
      date,
      description: merchant,
      amount,
      type: 'DEBIT',
      isExcluded: false,
      source: 'CSV',
      sourceFile: 'sample-data.csv',
      isManuallyCategorized: false,
    };
    transactions.push(transaction);
  }

  // Add some income/payment transactions (credits)
  for (let month = 0; month < 12; month++) {
    // Monthly salary
    const salaryDate = calendarDate(2025, month, 1);
    transactions.push({
      id: await generateTransactionId({
        date: salaryDate,
        amount: -3500,
        description: 'Employer Direct Deposit - Salary'
      }),
      date: salaryDate,
      description: 'Employer Direct Deposit - Salary',
      amount: -3500,
      type: 'CREDIT',
      isExcluded: false,
      source: 'CSV',
      sourceFile: 'sample-data.csv',
      isManuallyCategorized: false,
    });

    // Occasional credit card payment
    if (month % 2 === 0) {
      const paymentDate = calendarDate(2025, month, 28);
      const paymentAmount = -randomAmount(500, 1500);
      transactions.push({
        id: await generateTransactionId({
          date: paymentDate,
          amount: paymentAmount,
          description: 'DIRECTPAY FULL BALANCE - Payment'
        }),
        date: paymentDate,
        description: 'DIRECTPAY FULL BALANCE - Payment',
        amount: paymentAmount,
        type: 'CREDIT',
        isExcluded: false,
        source: 'CSV',
        sourceFile: 'sample-data.csv',
        isManuallyCategorized: false,
      });
    }
  }

  // Sort transactions by date
  transactions.sort((a, b) => a.date.localeCompare(b.date));

  return transactions;
}
