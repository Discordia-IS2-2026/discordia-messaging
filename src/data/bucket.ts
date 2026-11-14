export const bucketFor = (date: Date): number =>
  date.getUTCFullYear() * 100 + (date.getUTCMonth() + 1);

export const currentBucket = (): number => bucketFor(new Date());

export const previousBucket = (bucket: number): number =>
  bucket % 100 === 1 ? (Math.floor(bucket / 100) - 1) * 100 + 12 : bucket - 1;

export const nextBucket = (bucket: number): number =>
  bucket % 100 === 12 ? (Math.floor(bucket / 100) + 1) * 100 + 1 : bucket + 1;
