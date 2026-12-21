import { TestBed } from '@angular/core/testing';
import { HttpClientTestingModule, HttpTestingController } from '@angular/common/http/testing';

import { PendingUnsubscribeService } from './pending-unsubscribe.service';
import { environment } from 'src/environments/environment';

describe('PendingUnsubscribeService', () => {
  let service: PendingUnsubscribeService;
  let httpMock: HttpTestingController;

  const backendUrl = `${environment.API_BASE_URL}/air/belair_channel.php`;

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({
      imports: [HttpClientTestingModule],
    });
    service = TestBed.inject(PendingUnsubscribeService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
    localStorage.clear();
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  it('starts with an empty queue', () => {
    expect(service.hasPending()).toBe(false);
    expect(service.getPending()).toEqual([]);
  });

  it('adds a subscription to the queue', () => {
    const sub = { uniqueId: 'test-123', key: 'fcm-token' };
    service.add(sub);
    expect(service.hasPending()).toBe(true);
    expect(service.getPending()).toEqual([sub]);
  });

  it('does not add duplicate uniqueIds', () => {
    const sub = { uniqueId: 'test-123', key: 'fcm-token' };
    service.add(sub);
    service.add(sub);
    expect(service.getPending().length).toBe(1);
  });

  it('does not add subscriptions without a uniqueId', () => {
    service.add({ key: 'fcm-token' });
    expect(service.hasPending()).toBe(false);
  });

  it('retryPendingDeletes returns true immediately for an empty queue', (done) => {
    service.retryPendingDeletes().subscribe(result => {
      expect(result).toBe(true);
      done();
    });
  });

  it('retryPendingDeletes sends DELETE and removes successful entries', (done) => {
    service.add({ uniqueId: 'a-1', key: 'token-a' });
    service.add({ uniqueId: 'b-2', key: 'token-b' });

    service.retryPendingDeletes().subscribe(result => {
      expect(result).toBe(true);
      expect(service.hasPending()).toBe(false);
      done();
    });

    const reqA = httpMock.expectOne(`${backendUrl}?key=token-a&uniqueId=a-1`);
    expect(reqA.request.method).toBe('DELETE');
    reqA.flush('OK', { status: 200, statusText: 'OK' });

    const reqB = httpMock.expectOne(`${backendUrl}?key=token-b&uniqueId=b-2`);
    expect(reqB.request.method).toBe('DELETE');
    reqB.flush('OK', { status: 200, statusText: 'OK' });
  });

  it('keeps failed entries in the queue after a partial retry', (done) => {
    service.add({ uniqueId: 'a-1', key: 'token-a' });
    service.add({ uniqueId: 'b-2', key: 'token-b' });

    service.retryPendingDeletes().subscribe(result => {
      expect(result).toBe(false);
      expect(service.hasPending()).toBe(true);
      expect(service.getPending().length).toBe(1);
      expect(service.getPending()[0].uniqueId).toBe('b-2');
      done();
    });

    const reqA = httpMock.expectOne(`${backendUrl}?key=token-a&uniqueId=a-1`);
    reqA.flush('OK', { status: 200, statusText: 'OK' });

    const reqB = httpMock.expectOne(`${backendUrl}?key=token-b&uniqueId=b-2`);
    reqB.error(new ErrorEvent('network error'), { status: 0 });
  });

  it('returns false and keeps everything when all retries fail', (done) => {
    service.add({ uniqueId: 'a-1', key: 'token-a' });

    service.retryPendingDeletes().subscribe(result => {
      expect(result).toBe(false);
      expect(service.hasPending()).toBe(true);
      done();
    });

    const req = httpMock.expectOne(`${backendUrl}?key=token-a&uniqueId=a-1`);
    req.error(new ErrorEvent('network error'), { status: 0 });
  });
});
