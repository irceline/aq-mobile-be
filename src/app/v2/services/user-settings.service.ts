import { Injectable } from '@angular/core';
import { LoadingController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { BehaviorSubject, forkJoin, Observable, of, Subscription, timer } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';

import locations from '../../../assets/locations.json';
import * as Sentry from '@sentry/angular';
import { UserLocation } from '../Interfaces';
import { UserLocationNotificationsService } from './user-location-notifications/user-location-notifications.service';
import { PendingUnsubscribeService } from './push-notifications/pending-unsubscribe.service';
import { BackendSubscriptionSyncService } from './push-notifications/backend-subscription-sync.service';

const userLocationsLSkey = 'belAir.userLocations';
const userAqiIndexThresholdKey = 'belAir.aqiIndexThreshold';

const userLocationNotificationsLSkey = 'belAir.userLocationNotifications';

@Injectable({
  providedIn: 'root',
})
export class UserSettingsService {

  public $userLocations: BehaviorSubject<UserLocation[]>;
  public $userAqiIndexThreshold: BehaviorSubject<number>;

  public $userLocationNotificationsActive: BehaviorSubject<boolean>;

  // @ts-ignore
  private _selectedUserLocation: UserLocation;
  // @ts-ignore
  private _loadingInstance: HTMLIonLoadingElement | null = null;
  // @ts-ignore
  private _toastInstance: HTMLIonToastElement;

  public get selectedUserLocation(): UserLocation {
    return this._selectedUserLocation
      ? this._selectedUserLocation
      : this._userLocations[0];
  }

  public set selectedUserLocation(ul: UserLocation) {
    this._selectedUserLocation = ul;
  }

  private _userLocations: UserLocation[] = [];

  private notificationExpirationTimer: Map<number, Subscription> = new Map();

  constructor(
    private userLocationNotificationSrvc: UserLocationNotificationsService,
    private pendingUnsubscribeSrvc: PendingUnsubscribeService,
    private subscriptionSyncSrvc: BackendSubscriptionSyncService,
    private translate: TranslateService,
    private loadingController: LoadingController,
    private toastController: ToastController,
  ) {
    this.$userLocationNotificationsActive = new BehaviorSubject(localStorage.getItem(userLocationNotificationsLSkey) === 'true');

    const userLocations = localStorage.getItem(userLocationsLSkey);
    const userAqiIndexThreshold = localStorage.getItem(userAqiIndexThresholdKey);

    console.log(`Got user AQI index threshold from localStorage:`, userAqiIndexThreshold);

    this.$userAqiIndexThreshold = new BehaviorSubject(userAqiIndexThreshold ? parseInt(userAqiIndexThreshold) : 6);

    if (userLocations) {
      // todo : some verification that the stored data is not corrupt
      this._userLocations = JSON.parse(userLocations).slice(0, 5);
      this._userLocations.forEach(e => {
        if (e.notification && e.notification.expiration) {
          e.notification.expiration = new Date(e.notification.expiration)
        }
      })
    } else {
      const startPoint = Math.floor(
        Math.random() * (locations.length - 5)
      );
      // randomly return 5 locations before integration
      // @ts-ignore
      this._userLocations = locations.slice(startPoint, startPoint + 0);
    }

    this.$userLocations = new BehaviorSubject(this._userLocations);

    this.registerNotificationHandling();
    this.syncBackendRegistrationsOnStartup();

    this.translate.onLangChange.subscribe(() => {
      if (this.$userLocationNotificationsActive.getValue()) {
        this.showLoading()
          .then(() => {
            this.unsubscribeNotification(true).subscribe(() => {
              this.subscribeNotification().subscribe(this.dismissLoading.bind(this))
            }, this.dismissLoading.bind(this));
          })
          .catch(() => this.dismissLoading())
      }
    });
  }

  public async showLoading() {
    this._loadingInstance = await this.loadingController.create({
      message: this.translate.instant(
        'v2.components.location-input.please-wait'
      ),
    });

    await this._loadingInstance.present();
  }

  private async showToast(message: string) {
    this._toastInstance = await this.toastController.create({
      message,
      duration: 3000,
    });

    this._toastInstance.present()
  }

  public async dismissLoading() {
    if (this._loadingInstance) {
      this._loadingInstance.dismiss()
      // this._loadingInstance.remove()
      // defensive: showLoading() can be called again before the previous
      // loader is dismissed (double toggle / threshold slider re-trigger),
      // overwriting _loadingInstance. Clear the reference so a later
      // dismissLoading can't dismiss the wrong (already dead) loader, and
      // force-close any leftover overlay from an overwritten instance.
      this._loadingInstance = null
      try {
        const top = await this.loadingController.getTop()
        if (top) await this.loadingController.dismiss()
      } catch (e) { /* nothing to dismiss */ }
    }
  }

  public setUserAQIIndexThreshold(value: number): void {
    this.$userAqiIndexThreshold.next(value);
    localStorage.setItem(userAqiIndexThresholdKey, value.toString());
  }

  public getUserSavedLocations(): UserLocation[] {
    return this._userLocations;
  }

  public async addUserLocation(location: UserLocation) {
    if (location != null) {
      // Check if the location is duplicate
      if (this._userLocations.find(loc => loc.latitude === location.latitude && loc.longitude === location.longitude) != undefined) {
        return;
      };

      this._userLocations.unshift(location);

      if (this.$userLocationNotificationsActive.getValue()) {
        await this.showLoading()

        this.userLocationNotificationSrvc
          .subscribeLocation(location, this.$userAqiIndexThreshold.value)
          .subscribe((subscribed) => {
            // next(true) = fully subscribed; next(false) = location saved but
            // the push subscription failed (no token/permission/plugin). The
            // location is kept in both cases — rolling it back made adding a
            // location look broken to the user.
            this.saveLocations()
            this.dismissLoading()

            const messageKey = subscribed
              ? 'v2.components.location-input.success-choose-location'
              : 'v2.components.location-input.saved-no-notifications'
            this.showToast(this.translate.instant(messageKey))
          },
            async (err) => {
              // Hard failure (backend registration rejected). Roll back.
              this.dismissLoading()
              this._userLocations = this._userLocations.filter(l => l.id !== location.id)
              console.log(`ERR: addUserLocation`, err)
              Sentry.captureMessage('Add user location failed', {
                level: 'error',
                extra: { error: String(err) }
              });
              this.showToast(this.translate.instant('v2.components.location-input.error-choose-location'))
            }
          );
      } else {
        // Notifications currently off: nothing to register now. When the
        // user re-enables notifications, subscribeNotification() →
        // subscribeLocation() will register and persist the subscription
        // (uniqueId included) before any removal can happen.
        this.saveLocations();
      }
    }
  }

  public updateUserLocationsOrder(newLocations: UserLocation[]) {
    this._userLocations = newLocations;
    this.saveLocations();
  }

  public updateUserLocationCoordinates(userLocation: UserLocation) {
    const matchedLocation = this._userLocations.find(e => e.id === userLocation.id);
    if (matchedLocation) {
      matchedLocation.label = userLocation.label;
      matchedLocation.latitude = userLocation.latitude;
      matchedLocation.longitude = userLocation.longitude;
      if (this.$userLocationNotificationsActive.getValue()) {
        this.showLoading().then(() => {
          this.userLocationNotificationSrvc.unsubscribeLocation(matchedLocation).subscribe(() => {
            this.userLocationNotificationSrvc.subscribeLocation(matchedLocation, this.$userAqiIndexThreshold.value).subscribe(
              () => this.dismissLoading(),
              () => this.dismissLoading()
            );
          }, () => this.dismissLoading())
        })
      }
      this.saveLocations();
    }
  }

  /**
   * Remove saved locations
   *
   * @param locationToRemove
   */
  public async removeUserLocation(locationToRemove: UserLocation) {
    await this.showLoading()

    this._userLocations = this._userLocations.filter(
      (l) => l.id !== locationToRemove.id
    );
    // Always attempt backend cleanup, regardless of the notifications-active
    // toggle: the DB row (not the local flag) decides whether the backend
    // keeps broadcasting to this device for that location. If the flag is off
    // but a server row survived (toggle-off failed halfway, stale flag from an
    // earlier session, legacy data), skipping the DELETE would leave the user
    // receiving notifications for a location that no longer exists in the app.
    // unsubscribeLocation() no-ops safely when there is nothing to release.
    this.userLocationNotificationSrvc.unsubscribeLocation(locationToRemove, false).subscribe(
      () => {
        this.saveLocations();
        this.dismissLoading()
      },
      (err) => {
        // Still persist the removal so the location never comes back from
        // localStorage while a stale push subscription may need cleanup on
        // the next subscribe pass (NEB-613).
        this.saveLocations();
        this.dismissLoading();
        Sentry.captureMessage('Remove user location failed', {
          level: 'error',
          extra: {
            error: String(err),
            hadSubscription: !!locationToRemove?.subscription,
            notificationsActive: this.$userLocationNotificationsActive.getValue()
          }
        });
        this.showToast(this.translate.instant('v2.components.location-input.error-remove-location'))
      }
    );
  }

  /**
   * Silent startup re-registration of every saved location against the
   * notification backend.
   *
   * The backend POST is an idempotent upsert (ON CONFLICT (key, lat, lng) DO
   * UPDATE SET version, language, creation_date, ...), so re-POSTing the same
   * locations on app start refreshes the stored app version / language for
   * EXISTING rows. Previously version was only written when a location was
   * added, so after an app update every old fcm_channel row kept the stale
   * version (feedback 2026-11-10, point 2).
   *
   * Deliberately does NOT reuse subscribeNotification(): that method flips the
   * notifications-active flag based on its result, which must never change as
   * a side effect of a silent background refresh (e.g. offline at launch).
   * Fire-and-forget: failures are only logged, no loading spinner, no toast.
   */
  private refreshBackendRegistrationsOnStartup(): void {
    if (!this.$userLocationNotificationsActive.getValue() || this._userLocations.length === 0) {
      return;
    }

    const reRegistrations = this._userLocations.map(uLoc =>
      this.userLocationNotificationSrvc.subscribeLocation(uLoc, this.$userAqiIndexThreshold.value)
        .pipe(catchError(() => of(false)))
    );

    forkJoin(reRegistrations).pipe(
      catchError(() => of(false)),
    ).subscribe(results => {
      // Persist any refreshed subscription payloads (uniqueId etc.) and report
      // how many locations re-registered successfully.
      this.saveLocations();
      const ok = (results as boolean[]).filter(r => r === true).length;
      console.log(`Startup notification re-registration: ${ok}/${this._userLocations.length} locations refreshed`);
    });
  }

  private syncBackendRegistrationsOnStartup(): void {
    const uniqueIds = Array.from(new Set(
      this.$userLocations.getValue()
        .map(location => location.subscription?.uniqueId)
        .filter((uniqueId): uniqueId is string => !!uniqueId),
    ));

    this.subscriptionSyncSrvc.sync(uniqueIds).subscribe(() => {
      this.retryPendingUnsubscribesOnStartup();
      this.refreshBackendRegistrationsOnStartup();
    });
  }

  /**
   * Retry backend DELETEs that failed while the device was offline
   * (NEB-842). Runs independently of the notifications-active toggle —
   * a stale fcm_channel row must be cleaned up regardless of whether the
   * user currently wants notifications.
   */
  private retryPendingUnsubscribesOnStartup(): void {
    if (!this.pendingUnsubscribeSrvc.hasPending()) return;

    this.pendingUnsubscribeSrvc.retryPendingDeletes().subscribe(
      (allSucceeded) => {
        if (!allSucceeded) {
          console.log('Some pending unsubscribes still failed; will retry on next startup');
        }
      },
      (err) => console.error('Pending unsubscribe retry error:', err),
    );
  }

  public subscribeNotification(): Observable<boolean> {
    const subscriptions = this.$userLocations.getValue().map(uLoc => {
      return this.userLocationNotificationSrvc.subscribeLocation(uLoc, this.$userAqiIndexThreshold.value);
    });

    if (subscriptions.length === 0) {
      return of(false);
    }

    return forkJoin(subscriptions).pipe(
      catchError(error => {
        console.error(error);
        return of(false);
      }),
      map(() => true),
      tap(r => {
        this.saveLocations();
        return this.setUserLocationsNotificationsActive(r);
      }),
    );
  }

  public unsubscribeNotification(performUpdate: boolean = false): Observable<boolean> {
    const unsubscriptions = this.$userLocations.getValue().map(uLoc => this.userLocationNotificationSrvc.unsubscribeLocation(uLoc, performUpdate));

    if (unsubscriptions.length === 0) {
      return of(false);
    }

    return forkJoin(unsubscriptions).pipe(
      catchError(error => {
        console.error(error);
        return of(false);
      }),
      map(() => false),
      tap(res => {
        this.saveLocations();
        return this.setUserLocationsNotificationsActive(res);
      })
    )
  }

  private setUserLocationsNotificationsActive(active: boolean) {
    localStorage.setItem(userLocationNotificationsLSkey, active + '');
    this.$userLocationNotificationsActive.next(active);
  }

  private saveLocations() {
    this.$userLocations.next(this._userLocations);
    // todo: cloud storage?
    localStorage.setItem(
      userLocationsLSkey,
      JSON.stringify(this._userLocations)
    );
  }

  private registerNotificationHandling() {
    this.userLocationNotificationSrvc.receivedUserLocationNotification.subscribe(notif => {
      if (notif.notification.expiration.getTime() > new Date().getTime()) {
        console.log(`receive Notification: ${notif.notification.topic}`);
        const matchedUserLocation = this._userLocations.find(e => {
          if (!e.subscription) {
            return false
          }

          return (String(e.subscription.lat) === String(notif.lat)
            && String(e.subscription.lng) === String(notif.lng)) ||
            // @ts-ignore
            (e.label.toLowerCase() === notif.notification.location_name.toLowerCase())
        });
        console.log(`notification location:'${matchedUserLocation?.label}'`);
        if (matchedUserLocation) {
          matchedUserLocation.notification = notif.notification;
          // @ts-ignore
          if (this.notificationExpirationTimer.has(matchedUserLocation.id)) {
            // @ts-ignore
            const t = this.notificationExpirationTimer.get(matchedUserLocation.id);
            // @ts-ignore
            if (!t.closed) {
              // @ts-ignore
              t.unsubscribe();
              // @ts-ignore
              this.notificationExpirationTimer.delete(matchedUserLocation.id);
            }
          }
          const expirationTimer = timer(notif.notification.expiration).subscribe(() => this.clearNotification(matchedUserLocation));
          // @ts-ignore
          this.notificationExpirationTimer.set(matchedUserLocation.id, expirationTimer);

          // set default user location
          this.selectedUserLocation = matchedUserLocation
        }

        this.saveLocations();
      } else {
        console.log(`Notification expired`);
      }
    });

    this._userLocations.forEach(e => {
      // @ts-ignore
      if (e.notification?.expiration.getTime() > new Date().getTime()) {
        if (e.notification) {
          // @ts-ignore
          this.notificationExpirationTimer.set(e.id, timer(e.notification.expiration).subscribe(() => this.clearNotification(e)));
        }
      } else {
        e.notification = null;
      }
    });
    this.saveLocations();
  }

  private clearNotification(ul: UserLocation) {
    console.log(`Clear expired notification ${ul.notification?.topic}`);
    ul.notification = null;
    // @ts-ignore
    this.notificationExpirationTimer.delete(ul.id);
    // Persist the removal, otherwise the expired notification comes back
    // from localStorage on the next cold start.
    this.saveLocations();
  }

}
