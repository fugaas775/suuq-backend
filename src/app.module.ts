import { ChatMiddleware } from './chat/chat.middleware';
// src/app.module.ts
/* eslint-disable @typescript-eslint/require-await */
import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { APP_GUARD } from '@nestjs/core';
import { APP_INTERCEPTOR } from '@nestjs/core';
// import { ThrottlerGuard } from '@nestjs/throttler';
import { AdminThrottlerGuard } from './common/guards/admin-throttler.guard';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerModule } from '@nestjs/throttler';
import { dataSourceOptions } from './ormconfig';
import { BullModule } from '@nestjs/bullmq';
import { AppVersionMiddleware } from './common/middleware/app-version.middleware';

// Import all your feature modules
import { UsersModule } from './users/users.module';
import { SuperAdminBootstrapService } from './users/super-admin-bootstrap.service';
import { AuthModule } from './auth/auth.module';
import { ProductsModule } from './products/products.module';
import { OrdersModule } from './orders/orders.module';
import { EbirrModule } from './ebirr/ebirr.module';
import { DelivererModule } from './deliverer/deliverer.module';
import { CategoriesModule } from './categories/categories.module';
import { SettingsModule } from './settings/settings.module';
import { TagModule } from './tags/tag.module';
import { CartModule } from './cart/cart.module';
import { VendorModule } from './vendor/vendor.module';
import { CountriesModule } from './countries/countries.module';
import { MpesaModule } from './mpesa/mpesa.module';
import { PaymentsModule } from './payments/payments.module';
import { CallbacksModule } from './callbacks/callbacks.module';
import { ReviewsModule } from './reviews/reviews.module';
import { NotificationsModule } from './notifications/notifications.module';
import { FirebaseModule } from './firebase/firebase.module';
import { MediaModule } from './media/media.module';
import { VerificationModule } from './verification/verification.module';
import { AdminModule } from './admin/admin.module';
import { HomeModule } from './home/home.module';
import { CurationModule } from './curation/curation.module';
import { MetricsModule } from './metrics/metrics.module';
import { RedisModule } from './redis/redis.module';
import { RolesModule } from './roles/roles.module';
import { SearchModule } from './search/search.module';
import { ShippingModule } from './shipping/shipping.module';
import { RealtimeModule } from './realtime/realtime.module';

import { EmailModule } from './email/email.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { FavoritesModule } from './favorites/favorites.module';
import { HealthModule } from './health/health.module';
import { ClientTelemetryModule } from './client-telemetry/client-telemetry.module';
import { SharedLessonPlansModule } from './shared-lesson-plans/shared-lesson-plans.module';
import { ModerationModule } from './moderation/moderation.module';
import { IdempotencyInterceptor } from './common/interceptors/idempotency.interceptor';
import { FeatureFlagsModule } from './common/feature-flags/feature-flags.module';
import { ProductRequestsModule } from './product-requests/product-requests.module';
import { WalletModule } from './wallet/wallet.module';
import { WithdrawalsModule } from './withdrawals/withdrawals.module';
import { ChatModule } from './chat/chat.module';
import { PromotionsModule } from './promotions/promotions.module';
import { CreditModule } from './credit/credit.module';
import { LinkingModule } from './linking/linking.module';
import { StarpayModule } from './starpay/starpay.module';
import { BranchesModule } from './branches/branches.module';
import { BranchStaffModule } from './branch-staff/branch-staff.module';
import { PartnerCredentialsModule } from './partner-credentials/partner-credentials.module';
import { PosSyncModule } from './pos-sync/pos-sync.module';
import { ProductAliasesModule } from './product-aliases/product-aliases.module';
import { FreeWorkspaceModule } from './free-workspace/free-workspace.module';
import { RetailModule } from './retail/retail.module';
import { SuppliersModule } from './suppliers/suppliers.module';
import { SupplierOffersModule } from './supplier-offers/supplier-offers.module';
import { SupplierFinancialsModule } from './supplier-financials/supplier-financials.module';
import { MarketingLeadsModule } from './marketing-leads/marketing-leads.module';
import { SellerWorkspaceModule } from './seller-workspace/seller-workspace.module';
import { BillingModule } from './billing/billing.module';
import { AccountingModule } from './accounting/accounting.module';
import { HospitalityModule } from './hospitality/hospitality.module';
import { PropertyRentalModule } from './property-rental/property-rental.module';
import { SchoolModule } from './school/school.module';
import { DistributionModule } from './distribution/distribution.module';
import { VehicleRegistryModule } from './vehicle-registry/vehicle-registry.module';
import { PayrollModule } from './payroll/payroll.module';
import { PurchasingModule } from './purchasing/purchasing.module';
import { IngredientsModule } from './ingredients/ingredients.module';
import { AttendanceModule } from './attendance/attendance.module';
import { SchoolGuardianModule } from './school-guardian/school-guardian.module';
import { StorefrontModule } from './storefront/storefront.module';
import { ConsumerModule } from './consumer/consumer.module';
import { ParkedOrdersModule } from './parked-orders/parked-orders.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env' }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRoot(dataSourceOptions), // Use the simplified, direct config
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (configService: ConfigService) => {
        const baseConnection = {
          url: configService.get('REDIS_URL') || 'redis://localhost:6379',
        } as any;

        if (process.env.NODE_ENV === 'test') {
          return {
            connection: {
              ...baseConnection,
              lazyConnect: true,
              enableOfflineQueue: false,
              maxRetriesPerRequest: 1,
            },
          };
        }

        return {
          connection: baseConnection,
        };
      },
    }),
    // Global Cache (Redis if configured, else in-memory)
    CacheModule.registerAsync({
      isGlobal: true,
      useFactory: async () => {
        const ttl = parseInt(process.env.DEFAULT_CACHE_TTL_MS || '60000', 10);
        const url = process.env.REDIS_URL || '';
        if (url) {
          try {
            const { default: redisStore } = await import(
              'cache-manager-redis-yet'
            );
            return {
              store: redisStore as any,
              url,
              ttl,
              pingInterval: 10000,
              // Optionally namespace keys
              // prefix: 'suuq:',
            } as any;
          } catch (e) {
            console.warn(
              'Redis cache store unavailable, falling back to memory:',
              (e as Error)?.message,
            );
          }
        }
        return { ttl } as any;
      },
    }),
    // Global rate limiting with optional Redis storage for multi-instance deployments
    ThrottlerModule.forRootAsync({
      useFactory: async () => {
        const ttl = parseInt(process.env.THROTTLE_TTL ?? '', 10) || 60000;
        const limit = parseInt(process.env.THROTTLE_LIMIT ?? '', 10) || 180;

        // Attempt to use Redis-backed storage if configured
        const redisUrl = process.env.REDIS_URL;
        const redisHost = process.env.REDIS_HOST;
        const redisPort = process.env.REDIS_PORT
          ? parseInt(process.env.REDIS_PORT, 10)
          : undefined;
        const redisPassword = process.env.REDIS_PASSWORD;

        try {
          if (redisUrl || redisHost) {
            const { createClient } = await import('redis');
            const client = redisUrl
              ? createClient({ url: redisUrl })
              : createClient({
                  socket: {
                    host: redisHost,
                    port: redisPort || 6379,
                  },
                  password: redisPassword,
                });
            await client.connect();

            // Lightweight Redis storage implementation for throttler
            const storage = {
              async getRecord(key: string) {
                const v: unknown = await client.get(key as any);
                const s =
                  typeof v === 'string'
                    ? v
                    : v && (v as any).toString
                      ? (v as any).toString('utf8')
                      : undefined;
                return s ? JSON.parse(s) : []; // array of timestamps
              },
              async addRecord(key: string, ttlMs: number) {
                const now = Date.now();
                const expireAt = Math.ceil(ttlMs / 1000);
                const records = await this.getRecord(key);
                records.push(now);
                const filtered = records.filter(
                  (t: number) => now - t <= ttlMs,
                );
                await client.set(key, JSON.stringify(filtered), {
                  EX: expireAt,
                });
              },
            } as any;

            return [{ ttl, limit, storage }];
          }
        } catch (e) {
          console.warn(
            'Redis throttler storage unavailable, using in-memory. Error:',
            (e as Error).message,
          );
        }

        return [
          {
            ttl,
            limit,
          },
        ];
      },
    }),

    // List all your feature modules
    UsersModule,
    AuthModule,
    EbirrModule,
    ProductsModule,
    EmailModule,
    OrdersModule,
    DelivererModule,
    CategoriesModule,
    SettingsModule,
    TagModule,
    VendorModule,
    CartModule,
    CountriesModule,
    MpesaModule,
    PaymentsModule,
    CallbacksModule,
    ReviewsModule,
    NotificationsModule,
    FirebaseModule,
    MediaModule,
    VerificationModule,
    AdminModule,
    HomeModule,
    CurationModule,
    FavoritesModule,
    MetricsModule,
    HealthModule,
    ClientTelemetryModule,
    SharedLessonPlansModule,
    RedisModule,
    RolesModule,
    ModerationModule,
    FeatureFlagsModule,
    SearchModule,
    ShippingModule,
    ProductRequestsModule,
    WalletModule,
    WithdrawalsModule,
    ChatModule,
    PromotionsModule,
    CreditModule,
    LinkingModule,
    StarpayModule,
    BranchesModule,
    BranchStaffModule,
    PartnerCredentialsModule,
    ProductAliasesModule,
    PosSyncModule,
    FreeWorkspaceModule,
    RetailModule,
    SuppliersModule,
    SupplierOffersModule,
    SupplierFinancialsModule,
    MarketingLeadsModule,
    HospitalityModule,
    PropertyRentalModule,
    SchoolModule,
    DistributionModule,
    VehicleRegistryModule,
    SellerWorkspaceModule,
    BillingModule,
    PayrollModule,
    PurchasingModule,
    IngredientsModule,
    AttendanceModule,
    SchoolGuardianModule,
    AccountingModule,
    StorefrontModule,
    ConsumerModule,
    ParkedOrdersModule,
  ],
  controllers: [AppController],
  // Apply rate limiting globally
  providers: [
    AppService,
    SuperAdminBootstrapService,
    {
      provide: APP_GUARD,
      useClass: AdminThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: IdempotencyInterceptor,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(AppVersionMiddleware).forRoutes('*');
    consumer.apply(ChatMiddleware).forRoutes('*');
  }
}
