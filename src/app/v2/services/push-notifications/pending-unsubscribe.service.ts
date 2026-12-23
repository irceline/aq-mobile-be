import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, forkJoin, of } from 'rxjs';
import { map } from 'rxjs/operators';
import * as Sentry from '@sentry/angular';

import { LocationSubscription } from '../../Interfaces';
import { environment } from 'src/environments/environment';

const PENDING_UNSUBSCRIBES_KEY = 'belAir.pendingUnsubscribes';
const NOTIFICATION_SUBSCRIPTION_BACKEND_URL = `${environment.API_BASE_URL}/air/belair_channel.php`;

@Injectable({ providedIn: 'root' })
export class PendingUnsubscribeService {

  constructor(private http: HttpClient) {}

  public add(subscription: LocationSubscription): void {
    if (!subscription.uniqueId) return;

    const pending = this.getPending();
    if (pending.some(p => p.uniqueId === subscription.uniqueId)) return;

    pending.push(subscription);
    localStorage.setItem(PENDING_UNSUBSCRIBES_KEY, JSON.stringify(pending));
  }

  public getPending(): LocationSubscription[] {
    const raw = localStorage.getItem(PENDING_UNSUBSCRIBES_KEY);
    if (!raw) return [];
    try {
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }

  public hasPending(): boolean {
    return this.getPending().length > 0;
  }

  /**
   * Re-attempt every queued backend DELETE. Entries are removed from the
   * queue individually — a failure on one does not discard the successes of
   * the others. Returns true only when every retry succeeded (or the queue
   * was already empty).
   */
  public retryPendingDeletes(): Observable<boolean> {
    const pending = this.getPending();
    if (pending.length === 0) return of(true);

    const attempts = pending.map(sub => this.attemptDelete(sub));
    return forkJoin(attempts).pipe(
      map((results: boolean[]) => results.every(r => r)),
    );
  }

  private attemptDelete(subscription: LocationSubscription): Observable<boolean> {
    return new Observable<boolean>((observer) => {
      const params: string[] = [];
      if (subscription.key) params.push(`key=${subscription.key}`);
      if (subscription.uniqueId) params.push(`uniqueId=${subscription.uniqueId}`);
      const query = params.length ? `?${params.join('&')}` : '';

      this.http.delete(`${NOTIFICATION_SUBSCRIPTION_BACKEND_URL}${query}`, {
        observe: 'response',
        responseType: 'text',
      }).subscribe(
        (response) => {
          if (response.status === 200) {
            this.removePending(subscription.uniqueId!);
          }
          observer.next(response.status === 200);
          observer.complete();
        },
        (error) => {
          Sentry.captureMessage('Pending unsubscribe retry failed', {
            level: 'warning',
            extra: { uniqueId: subscription.uniqueId, error: String(error) },
          });
          observer.next(false);
          observer.complete();
        },
      );
    });
  }

  private removePending(uniqueId: string): void {
    const pending = this.getPending().filter(p => p.uniqueId !== uniqueId);
    localStorage.setItem(PENDING_UNSUBSCRIBES_KEY, JSON.stringify(pending));
  }
}
