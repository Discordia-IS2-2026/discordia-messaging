export const bucketFor = (date: Date): number =>
  date.getUTCFullYear() * 100 + (date.getUTCMonth() + 1);

export const currentBucket = (): number => bucketFor(new Date());
