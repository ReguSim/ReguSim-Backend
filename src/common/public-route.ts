import { SetMetadata } from '@nestjs/common';

export const PUBLIC_ROUTE = Symbol('regusim.public-route');
export const PublicRoute = (): MethodDecorator & ClassDecorator => SetMetadata(PUBLIC_ROUTE, true);
