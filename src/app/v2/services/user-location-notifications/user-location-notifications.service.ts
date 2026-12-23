import { HttpClient } from '@angular/common/http';
import { Injectable, NgZone } from '@angular/core';
import * as Sentry from '@sentry/angular';
import { NavController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Observable, Observer, Subject } from 'rxjs';

import { LocationSubscription, UserLocation } from '../../Interfaces';
import { EncryptionService } from '../encryption/encryption.service';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import { PendingUnsubscribeService } from '../push-notifications/pending-unsubscribe.service';
import { PushNotification } from './../push-notifications/push-notifications.service';
import { UserLocationTopicGeneratorService } from './user-location-topic-generator.service';
import { environment } from 'src/environments/environment';

export enum UserLocationSubscriptionError {
  BackendRegistration,
  NotificationSubscription
}

export interface UserLocationNotification {
  lat: number;
  lng: number;
  notification: PushNotification
}

const NOTIFICATION_SUBSCRIPTION_BACKEND_URL = `${environment.API_BASE_URL}/air/belair_channel.php`;
// const NOTIFICATION_SUBSCRIPTION_BACKEND_URL = `https://api-production-065b.up.railway.app/air/belair_channel.php`;
// const NOTIFICATION_SUBSCRIPTION_BACKEND_URL = `${environment.API_BASE_URL}/air/belair_channel.debug.php`;
const USER_LOCATION_SUBSCRIPTIONS_PARAM = 'user_location_subscriptions';

@Injectable({
  providedIn: 'root'
})
export class UserLocationNotificationsService {

  public receivedUserLocationNotification: Subject<UserLocationNotification> = new Subject();

  constructor(
    private notifications: PushNotificationsService,
    private encryption: EncryptionService,
    private pendingUnsubscribeSrvc: PendingUnsubscribeService,
    private http: HttpClient,
    private translate: TranslateService,
    private topicGenerator: UserLocationTopicGeneratorService,
    private nav: NavController,
    private zone: NgZone
  ) {

    this.notifications.notificationReceived.subscribe(notification => {
      if (this.topicGenerator.isUserLocationTopic(notification.topic)) {
        const coords = this.topicGenerator.generateLatLngOfTopic(notification.topic);
        this.receivedUserLocationNotification.next({
          // @ts-ignore
          lat: coords.lat,
          // @ts-ignore
          lng: coords.lng,
          notification
        });
      }
    });
  }

  // @ts-ignore
  public subscribeLocation(location: UserLocation, index: number = null): Observable<boolean> {
    const langCode = this.translate.currentLang;
    return new Observable<boolean>((observer: Observer<boolean>) => {
      // token + version are fetched asynchronously (FCM) — await them so the
      // payload never contains key/version=undefined (NEB-614: server insert
      // failed with null key because the token promise hadn't resolved yet).
      // Uses a bounded wait so a hung getToken() (permission prompt never
      // answered, plugin unavailable) can't leave the loading spinner up
      // forever — it fails fast into the normal error path instead.
      this.notifications.fcmTokenReadyWithTimeout()
        .then(() => this.notifications.appVersionReady)
        .then(() => {
          // @ts-ignore
          const subscription = this.generateSubscriptionObject(location.latitude, location.longitude, location.label, langCode, index, location.subscription ? location.subscription.uniqueId : null);

          // register to Backend
          this.registerSubscription(subscription).subscribe(
            (data: any) => {
              if (data) {
                // subscribe to Topic
                const topic = this.topicGenerator.generateTopic(data.lat, data.lng, langCode);
                this.notifications.subscribeTopic(topic).subscribe(
                  () => {
                    location.subscription = {
                      ...data,
                      uniqueId: data.unique_id
                    };

                    observer.next(true);
                    observer.complete();
                  },
                  () => {
                    // Topic subscription failed (e.g. permission denied mid-flow)
                    // but the backend row WAS created. Keep the subscription info
                    // so a later remove/change can still DELETE the row, save the
                    // location, and signal a partial success instead of rolling
                    // back the user's add (which read as "adding doesn't work").
                    location.subscription = {
                      ...data,
                      uniqueId: data.unique_id
                    };
                    Sentry.captureMessage('Location saved but FCM topic subscription failed', {
                      level: 'warning',
                      extra: { uniqueId: data.unique_id, topic }
                    });
                    observer.next(false);
                    observer.complete();
                  }
                )
              } else {
                console.log(`registerSubscription failed`, subscription);
                this.publishError(observer, UserLocationSubscriptionError.BackendRegistration);
              }
            },
            error => {
              Sentry.captureMessage('Location subscribe: backend registration failed', {
                level: 'error',
                extra: { uniqueId: subscription.uniqueId, lat: subscription.lat, lng: subscription.lng }
              });
              this.publishError(observer, error);
            }
          );
        })
        .catch(error => {
          // FCM token/version unavailable (web preview, unsynced native build,
          // permission prompt dismissed, getToken timeout). This must NOT fail
          // the add-location flow: save the location without a push
          // subscription (next(false)) so the user keeps their location and
          // gets a "saved without notifications" toast instead of a rollback.
          Sentry.captureMessage('Location saved without notifications (FCM token/version unavailable)', {
            level: 'warning',
            extra: { lat: location.latitude, lng: location.longitude, error: String(error) }
          });
          // Persist a uniqueId-only stub so a later removal always has the id
          // the backend row will carry (the generated id is echoed back and
          // stored by the backend even when the register failed here). Without
          // this stub the DELETE would skip the backend entirely or match
          // nothing (NEB-613 stale-row fix).
          if (!location.subscription) {
            location.subscription = { uniqueId: this.generateKey() };
          }
          observer.next(false);
          observer.complete();
        });
    });
  }

  public unsubscribeLocation(location: UserLocation, performUpdate: boolean = false): Observable<boolean> {
    return new Observable<boolean>((observer: Observer<boolean>) => {
      const langCode = this.translate.currentLang;

      // Always release the FCM topic, even when the backend registration could
      // not be deleted: a failed backend delete must never leave the device
      // subscribed to push notifications for a removed/changed location (NEB-613).
      const unsubscribeTopic = (lat: number, lng: number, language: string) => {
        const topic = this.topicGenerator.generateTopic(lat, lng, language);
        // unsubscribe from Topic
        this.notifications.unsubscribeTopic(topic).subscribe(
          () => {
            // @ts-ignore
            location.subscription = null;
            observer.next(true);
            observer.complete();
          },
          error => {
            Sentry.captureMessage('Location unsubscribe: FCM topic unsubscribe failed', {
              level: 'error',
              extra: { topic, hadSubscription: !!location.subscription, performUpdate }
            });
            this.publishError(observer, UserLocationSubscriptionError.NotificationSubscription);
          }
        )
      };

      if (location.subscription?.uniqueId) {
        const subscription: LocationSubscription = location.subscription;

        if (performUpdate) {
          // Language-change flow: only the FCM topic needs to be released.
          unsubscribeTopic(subscription.lat ?? location.latitude!, subscription.lng ?? location.longitude!, subscription.language ?? langCode);
        } else {
          // unregister from Backend, then release the topic either way so a
          // failed backend delete can't leave a stale subscription behind.
          // Works for BOTH a full subscription and a uniqueId-only stub:
          // deleteSubscription omits absent params, so a stub (no key)
          // produces a key-less DELETE the backend's legacy handler accepts.
          this.deleteSubscription(subscription).subscribe(
            () => unsubscribeTopic(subscription.lat ?? location.latitude!, subscription.lng ?? location.longitude!, subscription.language ?? langCode),
            () => {
              // Queue for retry: the backend row was not deleted (likely
              // offline). Persist the subscription data before the FCM topic
              // unsubscribe clears location.subscription, so a later startup
              // can retry the DELETE and prevent stale notifications (NEB-842).
              this.pendingUnsubscribeSrvc.add(subscription);
              unsubscribeTopic(subscription.lat ?? location.latitude!, subscription.lng ?? location.longitude!, subscription.language ?? langCode);
            }
          );
        }
      } else {
        // No stored subscription info; best-effort release of the topic built
        // from the location coordinates so stale topic subscriptions can't
        // keep producing notifications (NEB-613).
        if (location.latitude != null && location.longitude != null) {
          unsubscribeTopic(location.latitude, location.longitude, langCode);
        } else {
          observer.next(true);
          observer.complete();
        }
      }
    });
  }

  private registerSubscription(subscription: LocationSubscription): Observable<LocationSubscription> {
    return new Observable<LocationSubscription>((observer: Observer<any>) => {

      const encriptedSubscription = this.encryption.encrypt(JSON.stringify(subscription));
      if (encriptedSubscription) {
        this.http.post(NOTIFICATION_SUBSCRIPTION_BACKEND_URL, encriptedSubscription, {
          observe: 'response',
          responseType: 'text'
        }).subscribe(
          response => {
            observer.next(typeof response.body === 'string' ? JSON.parse(response.body) : null);
            observer.complete();

          }, () => {
            observer.error(UserLocationSubscriptionError.BackendRegistration);
            observer.complete();
          });
      } else {
        observer.error(UserLocationSubscriptionError.BackendRegistration);
        observer.complete();
      }
    });
  }

  private deleteSubscription(subscription: LocationSubscription): Observable<boolean> {
    return new Observable<boolean>((observer: Observer<boolean>) => {
      // Build the query defensively: omit params that are absent instead of
      // sending the literal string "null"/"undefined" (which the backend
      // treats as a real value and matches nothing). A key-less DELETE hits
      // the backend's legacy handler for stub-only subscriptions.
      const params: string[] = [];
      if (subscription.key) params.push(`key=${subscription.key}`);
      if (subscription.uniqueId) params.push(`uniqueId=${subscription.uniqueId}`);
      const query = params.length ? `?${params.join('&')}` : '';
      this.http.delete(`${NOTIFICATION_SUBSCRIPTION_BACKEND_URL}${query}`, {
        observe: 'response',
        responseType: 'text'
      }).subscribe(
        response => {
          observer.next(response.status === 200);
          observer.complete();
        }, () => {
          Sentry.captureMessage('Location unsubscribe: backend DELETE failed', {
            level: 'error',
            extra: { uniqueId: subscription.uniqueId, keyMatchesCurrentToken: subscription.key === this.notifications.fcmToken }
          });
          observer.error(UserLocationSubscriptionError.BackendRegistration);
          observer.complete();
        });
    });
  }

  private publishError(observer: Observer<boolean>, error: UserLocationSubscriptionError) {
    observer.error(error);
    observer.complete();
  }

  // @ts-ignore
  private generateSubscriptionObject(lat: number, lng: number, label: string, language: string, index: number, uniqueId: string = null): LocationSubscription {
    return {
      lat,
      lng,
      language,
      location_name: label,
      index,
      key: this.notifications.fcmToken,
      version: this.notifications.appVersion,
      uniqueId: uniqueId ? uniqueId : this.generateKey()
    };
  }

  private generateKey(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      // tslint:disable-next-line:no-bitwise
      const r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }
}
