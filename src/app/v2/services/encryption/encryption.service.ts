import { Injectable } from '@angular/core';
import { Platform } from '@ionic/angular';
// import { FirebaseX } from '@ionic-native/firebase-x/ngx'; // not used anymore
import { FirebaseRemoteConfig } from '@capacitor-firebase/remote-config';
import CryptoJS from 'crypto-js';

const FIREBASE_REMOTE_CONFIG_KEY = 'feedback_key';

@Injectable({
  providedIn: 'root'
})
export class EncryptionService {

  private key: CryptoJS.WordArray;
  private keyReadyPromise: Promise<boolean> | null = null;

  constructor(
    private platform: Platform
  ) {
    this.platform.ready().then(() => {
      if (this.platform.is('cordova')) {
        // OLD VERSION
        // this.firebase.fetch(600)
        //   .then(() => {
        //     this.firebase.activateFetched().then(() => {
        //       this.firebase.getValue(FIREBASE_REMOTE_CONFIG_KEY)
        //         .then(key => {
        //           console.log(`Fetched key from firebase: '${key}'`);
        //           return this.key = CryptoJS.enc.Base64.parse(key);
        //         })
        //         // TODO: error handling!
        //         .catch((error: any) => console.error(error));
        //     });
        //   })
        //   .catch();
        FirebaseRemoteConfig.fetchConfig({ minimumFetchIntervalInSeconds: 600})
          .then(() => {
            FirebaseRemoteConfig.activate().then(() => {
              FirebaseRemoteConfig.getString({ key: FIREBASE_REMOTE_CONFIG_KEY })
                .then(key => {
                  console.log(`Fetched key from firebase:`, key.value);
                  return this.key = CryptoJS.enc.Base64.parse(key.value);
                })
                .catch((error: any) => console.error(error));
            })
          })
          .catch();
      }
    });
  }

  public get keyReady(): Promise<boolean> {
    if (this.key) return Promise.resolve(true);

    if (!this.keyReadyPromise) {
      const started = Date.now();
      this.keyReadyPromise = new Promise<boolean>(resolve => {
        const interval = setInterval(() => {
          if (this.key) {
            clearInterval(interval);
            resolve(true);
            return;
          }

          if (Date.now() - started >= 5000) {
            clearInterval(interval);
            this.keyReadyPromise = null;
            resolve(false);
          }
        }, 100);
      });
    }

    return this.keyReadyPromise;
  }

  public encrypt(data: string): string {
    if (this.key) {
      // console.log(`Encode data ${JSON.stringify(data, null, 0)} with key '${this.key.toString(CryptoJS.enc.Base64)}'`);
      const iv = CryptoJS.enc.Utf8.parse(CryptoJS.lib.WordArray.random(8));
      const cyphertext_raw = CryptoJS.AES.encrypt(data, this.key, { iv: iv, mode: CryptoJS.mode.CBC });
      const hmac = CryptoJS.HmacSHA256(cyphertext_raw.toString(), this.key.toString(CryptoJS.enc.Base64));
      const result = btoa(
        atob(iv.toString(CryptoJS.enc.Base64))
        + hmac.toString(CryptoJS.enc.Hex)
        + atob(cyphertext_raw.toString()
        ));
      return result;
    }
    return '';
  }

}
