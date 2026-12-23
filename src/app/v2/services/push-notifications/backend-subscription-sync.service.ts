import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import * as Sentry from '@sentry/angular';
import { Observable } from 'rxjs';

import { EncryptionService } from '../encryption/encryption.service';
import { PushNotificationsService } from './push-notifications.service';
import { environment } from 'src/environments/environment';

const NOTIFICATION_SUBSCRIPTION_SYNC_URL = `${environment.API_BASE_URL}/air/belair_channel_sync.php`;

@Injectable({ providedIn: 'root' })
export class BackendSubscriptionSyncService {

  constructor(
    private encryption: EncryptionService,
    private notifications: PushNotificationsService,
    private http: HttpClient,
  ) {}

  public sync(uniqueIds: string[]): Observable<boolean> {
    return new Observable<boolean>(observer => {
      void this.syncBackendRegistrations(uniqueIds).then(success => {
        observer.next(success);
        observer.complete();
      });
    });
  }

  private async syncBackendRegistrations(uniqueIds: string[]): Promise<boolean> {
    const token = await this.notifications.getFcmTokenWithoutPermissionPrompt();

    if (!token) return false;

    const keyReady = await this.encryption.keyReady;

    if (!keyReady) return false;

    const encryptedPayload = this.encryption.encrypt(JSON.stringify({
      key: token,
      uniqueIds,
    }));

    if (!encryptedPayload) return false;

    return new Promise<boolean>(resolve => {
      this.http.post(NOTIFICATION_SUBSCRIPTION_SYNC_URL, encryptedPayload, {
        observe: 'response',
        responseType: 'text',
      }).subscribe(
        response => resolve(response.status === 200),
        error => {
          Sentry.captureMessage('Backend subscription sync failed', {
            level: 'warning',
            extra: { expectedCount: uniqueIds.length, error: String(error) },
          });
          resolve(false);
        },
      );
    });
  }
}
