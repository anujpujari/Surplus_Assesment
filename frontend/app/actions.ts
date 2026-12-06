'use server';

import { revalidatePath } from 'next/cache';
import { postRetry } from './api';

export async function retryEvent(eventId: string) {
  const result = await postRetry(eventId);
  revalidatePath('/');
  return result;
}
